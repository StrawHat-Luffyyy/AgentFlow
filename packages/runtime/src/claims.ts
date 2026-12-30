import { randomUUID } from "node:crypto";
import { type Database, type Transaction, withTransaction } from "@agentflow/db";
import { type OperationJob, operationJobSchema } from "@agentflow/shared";
import { dispatchNextGeneration, type Queryable } from "./core.js";
import type { EnvironmentLimitDefaults } from "./limits.js";

export interface ClaimedOperation {
  runId: string;
  operationId: string;
  workflowVersionId: string;
  attemptId: string;
  attemptNo: number;
  leaseEpoch: number;
  workerId: string;
  nodeKey: string;
  kind: string;
  handler: string;
  effectClass: string;
  toolVersion: string;
  position: number;
  input: Record<string, unknown>;
  attemptDeadlineAt: Date;
  agentConfig: {
    provider: string;
    model: string;
    instructions: string;
    allowedTools: string[];
    maxTurns: number;
    maxOutputTokens?: number;
    outputKey?: string;
    /** Declared prompt inputs (brief §2.4); absent means the full step input. */
    inputs?: string[];
    temperature?: number;
    seed?: number;
  } | null;
  /** Run-level budget (brief §2.5), read at claim time; null or absent means unbudgeted. */
  budget?: { maxTokens: number | null; maxCostUsd: number | null } | null;
  /** The environment's daily limit, read at claim time; null or absent means unlimited. */
  maxTokensPerDay?: number | null;
}

/** Thrown inside a claim to undo it. */
export class ConcurrencyLimitReached extends Error {}

/** How long a step refused for the limit waits before it is offered again, at the earliest. */
const refusedClaimDelayMs = 250;

export async function claimOperation(
  database: Database,
  rawJob: OperationJob,
  workerId: string,
  leaseMs: number,
  attemptTimeoutMs = leaseMs,
  defaults: EnvironmentLimitDefaults = {},
): Promise<ClaimedOperation | null> {
  const job = operationJobSchema.parse(rawJob);
  try {
    return await withTransaction(database, (transaction) => claim(transaction, job, workerId, leaseMs, attemptTimeoutMs, defaults));
  } catch (error) {
    if (!(error instanceof ConcurrencyLimitReached)) throw error;
    await withTransaction(database, (transaction) => offerAgain(transaction, job));
    return null;
  }
}

/**
 * The steps that may start: the run is open, runs, waits for nothing, and this delivery is the current
 * one. A remote step may only be claimed through `claimRemoteStep`, and that claims nothing else.
 */
const eligible = (row: {
  kind: string; workflow_version_id: string; lifecycle: string; control: string; wait_reason: string;
  deadline_valid: boolean; status: string; dispatch_generation: number;
} | undefined, job: OperationJob, remote = false): boolean => row !== undefined &&
  (row.kind === "REMOTE") === remote &&
  row.workflow_version_id === job.workflowVersionId &&
  row.lifecycle === "OPEN" &&
  row.control === "RUN" &&
  row.wait_reason === "NONE" &&
  row.deadline_valid &&
  row.status === "READY" &&
  row.dispatch_generation === job.dispatchGeneration;

/** Refusing a claim uses up its delivery, so the step needs another. The dispatcher holds it back until there is room. */
async function offerAgain(transaction: Transaction, job: OperationJob): Promise<void> {
  const row = (await transaction.query<Parameters<typeof eligible>[0] & { id: string; run_id: string }>(
    `SELECT ws.id, ws.run_id, ws.kind, wr.workflow_version_id, wr.lifecycle, wr.control, wr.wait_reason,
       (wr.deadline_at > now()) AS deadline_valid, ws.status, ws.dispatch_generation
     FROM workflow_runs wr JOIN workflow_steps ws ON ws.run_id = wr.id
     WHERE wr.id = $1 AND ws.id = $2 FOR UPDATE OF wr, ws`, [job.runId, job.operationId])).rows[0];
  if (!row || !eligible(row, job)) return;
  await dispatchNextGeneration(transaction, row, "DISPATCH_DEFERRED", { delayMs: refusedClaimDelayMs });
}

/** Every claim goes through here. `claimedBy`: the principal claiming a remote step. Throws ConcurrencyLimitReached. */
export async function claim(
  transaction: Transaction, job: OperationJob, workerId: string, leaseMs: number, attemptTimeoutMs: number,
  defaults: EnvironmentLimitDefaults, claimedBy: string | null = null,
): Promise<ClaimedOperation | null> {
  const result = await transaction.query<{
    run_id: string;
    operation_id: string;
    workflow_version_id: string;
    lifecycle: string;
    control: string;
    wait_reason: string;
    deadline_valid: boolean;
    status: string;
    dispatch_generation: number;
    attempt_count: number;
    lease_epoch: number;
    node_key: string;
    kind: string;
    handler: string;
    effect_class: string;
    tool_version: string;
    position: number;
    input_json: Record<string, unknown>;
    agent_config_json: ClaimedOperation["agentConfig"];
    max_tokens: string | null;
    max_cost_usd: string | null;
    environment_id: string;
    max_running_steps: number | null;
    max_tokens_per_day: string | null;
  }>(
    `SELECT wr.id AS run_id, ws.id AS operation_id,
       wr.workflow_version_id, wr.lifecycle, wr.control, wr.wait_reason,
       (wr.deadline_at > now()) AS deadline_valid, ws.status,
       ws.dispatch_generation, ws.attempt_count, ws.lease_epoch,
       ws.node_key, ws.kind, ws.handler, ws.effect_class, ws.tool_version,
       ws.position, ws.input_json, ws.agent_config_json, wr.max_tokens, wr.max_cost_usd,
       wr.environment_id, e.max_running_steps, e.max_tokens_per_day
     FROM workflow_runs wr
     JOIN workflow_steps ws ON ws.run_id = wr.id
     JOIN environments e ON e.id = wr.environment_id
     WHERE wr.id = $1 AND ws.id = $2
     FOR UPDATE OF wr, ws`,
    [job.runId, job.operationId],
  );
  const row = result.rows[0];
  if (!row || !eligible(row, job, claimedBy !== null)) return null;

  const attemptId = randomUUID();
  const attemptNo = row.attempt_count + 1;
  const leaseEpoch = row.lease_epoch + 1;
  await transaction.query(
    `UPDATE workflow_steps
     SET status = 'RUNNING', attempt_count = $1, lease_owner = $2,
       lease_epoch = $3, lease_expires_at = now() + ($4 * interval '1 millisecond')
     WHERE id = $5`,
    [attemptNo, workerId, leaseEpoch, leaseMs, row.operation_id],
  );
  await transaction.query(
    `INSERT INTO step_attempts
       (id, step_id, attempt_no, epoch, worker_id, status, deadline_at, claimed_by)
     VALUES ($1, $2, $3, $4, $5, 'RUNNING', now() + ($6 * interval '1 millisecond'), $7)`,
    [attemptId, row.operation_id, attemptNo, leaseEpoch, workerId, attemptTimeoutMs, claimedBy],
  );

  const maxRunningSteps = row.max_running_steps ?? defaults.maxRunningSteps;
  if (maxRunningSteps !== undefined) {
    // One claim per environment at a time from here to the commit, which is why this comes last.
    // The count includes this step.
    await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`running-steps:${row.environment_id}`]);
    const running = await transaction.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workflow_steps WHERE status = 'RUNNING' AND environment_id = $1", [row.environment_id]);
    if (running.rows[0]!.count > maxRunningSteps) throw new ConcurrencyLimitReached();
  }

  return {
    runId: row.run_id,
    operationId: row.operation_id,
    workflowVersionId: row.workflow_version_id,
    attemptId,
    attemptNo,
    leaseEpoch,
    workerId,
    nodeKey: row.node_key,
    kind: row.kind,
    handler: row.handler,
    effectClass: row.effect_class,
    toolVersion: row.tool_version,
    position: row.position,
    input: row.input_json,
    attemptDeadlineAt: new Date(Date.now() + attemptTimeoutMs),
    agentConfig: row.agent_config_json,
    budget: row.max_tokens === null && row.max_cost_usd === null ? null : {
      maxTokens: row.max_tokens === null ? null : Number(row.max_tokens),
      maxCostUsd: row.max_cost_usd === null ? null : Number(row.max_cost_usd),
    },
    maxTokensPerDay: row.max_tokens_per_day === null ? defaults.maxTokensPerDay ?? null : Number(row.max_tokens_per_day),
  };
}

export async function renewOperationLease(
  database: Queryable,
  operation: ClaimedOperation,
  leaseMs: number,
): Promise<boolean> {
  const result = await database.query(
    `UPDATE workflow_steps
     SET lease_expires_at = now() + ($1 * interval '1 millisecond')
     WHERE id = $2 AND run_id = $3 AND status = 'RUNNING'
       AND lease_owner = $4 AND lease_epoch = $5
       AND lease_expires_at > now()`,
    [
      leaseMs,
      operation.operationId,
      operation.runId,
      operation.workerId,
      operation.leaseEpoch,
    ],
  );
  return result.rowCount === 1;
}
