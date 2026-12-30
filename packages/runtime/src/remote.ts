import { withTenantTransaction, type Database, type Transaction } from "@agentflow/db";
import { claim, ConcurrencyLimitReached, renewOperationLease, type ClaimedOperation } from "./claims.js";
import { commitCompletion } from "./completion.js";
import { hash, type TenantScope } from "./core.js";
import { beginExternalWrite, commitUnknownEffect, stepIdempotencyKey } from "./effects.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import { commitFailure } from "./failure.js";
import { claimedSettlement, claimedWork, lockClaim } from "./fence.js";
import type { EnvironmentLimitDefaults } from "./limits.js";

/**
 * The remote worker protocol (ARCHITECTURE.md, Decision 3). A customer's worker is as unreliable as
 * any other and less trusted: it passes the same claims, leases and fence, and reaches one tenant.
 * It names its claim by the attempt's id, which stands for one step under one lease epoch.
 */

/** Effect classes for which an attempt is recorded as a write from the moment it is claimed. */
const writes = new Set(["RECEIVER_IDEMPOTENT_WRITE", "UNSAFE_WRITE"]);

/** Claims the oldest ready remote step of the tenant that one of the handlers can run, or returns null. */
export async function claimRemoteStep(
  database: Database, tenant: TenantScope, principalId: string,
  input: { workerId: string; handlers: readonly string[]; leaseMs: number },
  defaults: EnvironmentLimitDefaults = {},
) {
  try {
    return await withTenantTransaction(database, tenant.environmentId, async (transaction) => {
      // Steps another worker is claiming are skipped, so workers do not wait for each other.
      const candidate = (await transaction.query<{
        run_id: string; id: string; workflow_version_id: string; dispatch_generation: number; max_attempts: number; timeout_ms: number;
      }>(
        `SELECT ws.run_id, ws.id, wr.workflow_version_id, ws.dispatch_generation, ws.max_attempts,
           (SELECT (wv.definition_json->'steps'->ws.position->>'timeoutMs')::integer FROM workflow_versions wv
            WHERE wv.id = wr.workflow_version_id) AS timeout_ms
         FROM workflow_runs wr JOIN workflow_steps ws ON ws.run_id = wr.id
         WHERE ws.environment_id = $1 AND ws.status = 'READY' AND ws.kind = 'REMOTE' AND ws.handler = ANY($2::text[])
           AND wr.lifecycle = 'OPEN' AND wr.control = 'RUN' AND wr.wait_reason = 'NONE' AND wr.deadline_at > now()
         ORDER BY ws.created_at, ws.id LIMIT 1
         FOR UPDATE OF wr, ws SKIP LOCKED`,
        [tenant.environmentId, input.handlers])).rows[0];
      if (!candidate) return null;
      const operation = await claim(transaction, {
        runId: candidate.run_id, operationId: candidate.id,
        workflowVersionId: candidate.workflow_version_id, dispatchGeneration: candidate.dispatch_generation,
      }, input.workerId, input.leaseMs, candidate.timeout_ms, defaults, principalId);
      if (!operation) return null;
      // Nobody here sees when the worker sends its write, so it may have from the start.
      if (writes.has(operation.effectClass)) {
        await beginExternalWrite(transaction, operation, { namespace: `remote:${operation.handler}`, account: "customer" });
      }
      const { leaseExpiresAt, deadlineAt } = (await transaction.query<{ leaseExpiresAt: Date; deadlineAt: Date }>(
        `SELECT ws.lease_expires_at AS "leaseExpiresAt", LEAST(sa.deadline_at, wr.deadline_at) AS "deadlineAt"
         FROM step_attempts sa JOIN workflow_steps ws ON ws.id = sa.step_id JOIN workflow_runs wr ON wr.id = ws.run_id
         WHERE sa.id = $1`, [operation.attemptId])).rows[0]!;
      return {
        attemptId: operation.attemptId,
        runId: operation.runId,
        stepId: operation.operationId,
        stepKey: operation.nodeKey,
        handler: operation.handler,
        effectClass: operation.effectClass,
        input: operation.input,
        attemptNo: operation.attemptNo,
        maxAttempts: candidate.max_attempts,
        idempotencyKey: stepIdempotencyKey(operation),
        leaseMs: input.leaseMs,
        leaseExpiresAt,
        deadlineAt,
      };
    });
  } catch (error) {
    // The claim was undone. The step stays ready and is found again once there is room.
    if (error instanceof ConcurrencyLimitReached) return null;
    throw error;
  }
}

interface RemoteAttempt extends ClaimedOperation {
  status: string;
  acceptedOutput: Record<string, unknown> | null;
  outOfTime: boolean;
}

/** Locks an attempt with its step and run. Only whoever claimed it gets past here; the fence still decides what they may do. */
async function lockAttempt(transaction: Transaction, tenant: TenantScope, principalId: string, attemptId: string): Promise<RemoteAttempt> {
  const attempt = (await transaction.query<RemoteAttempt & { claimedBy: string | null }>(
    `SELECT wr.id AS "runId", ws.id AS "operationId", wr.workflow_version_id AS "workflowVersionId",
       sa.id AS "attemptId", sa.attempt_no AS "attemptNo", sa.epoch AS "leaseEpoch", sa.worker_id AS "workerId",
       ws.node_key AS "nodeKey", ws.kind, ws.handler, ws.effect_class AS "effectClass", ws.tool_version AS "toolVersion",
       ws.position, ws.input_json AS input, sa.deadline_at AS "attemptDeadlineAt", sa.deadline_at <= now() AS "outOfTime", ws.agent_config_json AS "agentConfig",
       sa.status, sa.claimed_by AS "claimedBy", ws.accepted_output_json AS "acceptedOutput"
     FROM workflow_runs wr
     JOIN workflow_steps ws ON ws.run_id = wr.id
     JOIN step_attempts sa ON sa.step_id = ws.id
     WHERE sa.id = $1 AND sa.environment_id = $2 AND ws.kind = 'REMOTE'
     FOR UPDATE OF wr, ws, sa`,
    [attemptId, tenant.environmentId])).rows[0];
  if (!attempt) throw new NotFoundError("Step attempt not found");
  if (attempt.claimedBy !== principalId) throw new ForbiddenError("Someone else claimed this step");
  return attempt;
}

async function settledStep(transaction: Transaction, { attemptId, runId, operationId }: RemoteAttempt) {
  const { stepStatus, nextAttemptAt } = (await transaction.query<{ stepStatus: string; nextAttemptAt: Date | null }>(
    `SELECT status AS "stepStatus", next_attempt_at AS "nextAttemptAt" FROM workflow_steps WHERE id = $1`, [operationId])).rows[0]!;
  return { attemptId, runId, stepStatus, nextAttemptAt };
}

/** Renews the lease. Refused once it is lost, the run was cancelled, or the attempt or the run is out of time. */
export async function heartbeatRemoteStep(database: Database, tenant: TenantScope, principalId: string, attemptId: string, leaseMs: number) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const attempt = await lockAttempt(transaction, tenant, principalId, attemptId);
    await lockClaim(transaction, attempt, claimedWork, "Heartbeat");
    if (attempt.outOfTime) throw new ConflictError("Heartbeat rejected: the attempt is out of time");
    if (!await renewOperationLease(transaction, attempt, leaseMs)) throw new ConflictError("Heartbeat rejected by lease fencing");
    const { leaseExpiresAt } = (await transaction.query<{ leaseExpiresAt: Date }>(
      `SELECT lease_expires_at AS "leaseExpiresAt" FROM workflow_steps WHERE id = $1`, [attempt.operationId])).rows[0]!;
    return { attemptId, leaseMs, leaseExpiresAt };
  });
}

/** Accepts the result once. A worker that missed the answer may send the same result again. */
export async function completeRemoteStep(
  database: Database, tenant: TenantScope, principalId: string, attemptId: string, output: Record<string, unknown>,
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const attempt = await lockAttempt(transaction, tenant, principalId, attemptId);
    if (attempt.status === "SUCCEEDED") {
      if (hash(attempt.acceptedOutput) !== hash(output)) throw new ConflictError("This step already completed with a different output");
      return settledStep(transaction, attempt);
    }
    // Before commitCompletion, which settles a requested cancellation without looking at the lease.
    await lockClaim(transaction, attempt, claimedSettlement, "Completion");
    if (writes.has(attempt.effectClass)) await settleWrite(transaction, attempt, "SUCCEEDED", output);
    await commitCompletion(transaction, attempt, output);
    return settledStep(transaction, attempt);
  });
}

export async function failRemoteStep(
  database: Database, tenant: TenantScope, principalId: string, attemptId: string,
  failure: { code: string; message: string; retryable: boolean; retryAfterMs?: number | undefined; effect: "NONE" | "UNKNOWN" },
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const attempt = await lockAttempt(transaction, tenant, principalId, attemptId);
    await lockClaim(transaction, attempt, claimedSettlement, "Failure");
    // An idempotent write is safe to repeat, and an earlier attempt may have made it, so "NONE" says nothing there.
    if (attempt.effectClass === "UNSAFE_WRITE") {
      if (failure.effect !== "NONE") {
        await commitUnknownEffect(transaction, attempt, `${failure.code}: ${failure.message}`);
        return settledStep(transaction, attempt);
      }
      await settleWrite(transaction, attempt, "FAILED");
    }
    const settlement = await commitFailure(transaction, attempt, {
      code: failure.code,
      errorClass: failure.retryable ? "TRANSIENT" : "PERMANENT",
      message: failure.message,
      retryable: failure.retryable,
      retryAfterMs: failure.retryAfterMs,
    });
    if (!settlement.retryScheduled) {
      await transaction.query(
        "UPDATE idempotency_records SET status = 'FAILED_FINAL', updated_at = now() WHERE operation_id = $1 AND status = 'PREPARED'",
        [attempt.operationId]);
    }
    return settledStep(transaction, attempt);
  });
}

/** Settles the write of an attempt whose outcome the worker knows. FAILED means nothing was written, so a retry may write. */
async function settleWrite(transaction: Transaction, attempt: RemoteAttempt, outcome: "SUCCEEDED" | "FAILED", output?: Record<string, unknown>) {
  // What the worker returned is the only receipt there is.
  const receipt = output === undefined ? null : JSON.stringify(output);
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = $2, receipt_json = $3::jsonb, completed_at = now()
     WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`, [attempt.attemptId, outcome, receipt]);
  await transaction.query(
    `UPDATE idempotency_records SET status = $2, result_json = $3::jsonb, receipt_json = $3::jsonb, updated_at = now()
     WHERE operation_id = $1 AND status = 'IN_FLIGHT'`, [attempt.operationId, outcome === "SUCCEEDED" ? "SUCCEEDED" : "PREPARED", receipt]);
}
