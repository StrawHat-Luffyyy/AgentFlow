import { randomInt, randomUUID } from "node:crypto";
import { type Database, type Transaction, withTransaction } from "@agentflow/db";
import type { ClaimedOperation } from "./claims.js";
import { nextEventSequence } from "./core.js";
import {
  AttemptTimeoutError,
  ConflictError,
  NotFoundError,
  PermanentOperationError,
  RetryableOperationError,
} from "./errors.js";

export type OperationErrorClass = "TRANSIENT" | "PERMANENT" | "TIMEOUT";

export interface OperationFailure {
  code: string;
  errorClass: OperationErrorClass;
  message: string;
  retryable: boolean;
  retryAfterMs?: number | undefined;
}

const transientErrorCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN",
  "55P03", // lock_not_available
  "57014", // query_canceled (statement timeout)
  "57P01", "57P02", "57P03", // server shutting down, crashed, or starting
]);

/** PostgreSQL connection, transaction-rollback (deadlock, serialization) and resource classes. */
const transientSqlStateClass = /^(?:08|40|53)[0-9A-Z]{3}$/;

/** node-postgres reports a dropped or unavailable connection without a code. */
const connectionLostMessage = /^(?:Connection terminated|timeout exceeded when trying to connect)/;

function isTransientInfrastructureError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && (transientErrorCodes.has(code) || transientSqlStateClass.test(code))) return true;
    if (connectionLostMessage.test(current.message)) return true;
    current = current.cause;
  }
  return false;
}

/**
 * Ambiguous external writes never reach this function: executeToolOperation turns them into
 * UnknownEffectError first, so retrying a transient error here cannot repeat an unsafe effect.
 */
export function classifyOperationError(error: unknown): OperationFailure {
  if (error instanceof RetryableOperationError) {
    return {
      code: error.code,
      errorClass: "TRANSIENT",
      message: error.message.slice(0, 1_000),
      retryable: true,
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error instanceof AttemptTimeoutError) {
    return {
      code: "ATTEMPT_TIMEOUT",
      errorClass: "TIMEOUT",
      message: error.message.slice(0, 1_000),
      retryable: true,
    };
  }
  if (error instanceof PermanentOperationError) {
    return {
      code: error.code,
      errorClass: "PERMANENT",
      message: error.message.slice(0, 1_000),
      retryable: false,
    };
  }
  if (isTransientInfrastructureError(error)) {
    return {
      code: "INFRASTRUCTURE_UNAVAILABLE",
      errorClass: "TRANSIENT",
      message: (error as Error).message.slice(0, 1_000),
      retryable: true,
    };
  }
  return {
    code: "UNHANDLED_OPERATION_ERROR",
    errorClass: "PERMANENT",
    message: (error instanceof Error ? error.message : String(error)).slice(0, 1_000),
    retryable: false,
  };
}

interface LockedFailureState {
  lifecycle: string;
  control: string;
  deadline_valid: boolean;
  status: string;
  lease_owner: string | null;
  lease_epoch: number;
  lease_valid: boolean;
  attempt_count: number;
  max_attempts: number;
  retry_initial_ms: number;
  retry_multiplier: number;
  retry_cap_ms: number;
}

export function retryDelayMs(row: LockedFailureState, retryAfterMs?: number): number {
  const exponentialCap = Math.min(
    row.retry_cap_ms,
    row.retry_initial_ms * row.retry_multiplier ** Math.max(0, row.attempt_count - 1),
  );
  const sampled = exponentialCap <= 0 ? 0 : randomInt(Math.floor(exponentialCap) + 1);
  return Math.max(sampled, retryAfterMs ?? 0);
}

export async function cancelLockedOperation(
  transaction: Transaction,
  operation: ClaimedOperation,
): Promise<{ cancelled: true }> {
  await transaction.query(
    `UPDATE step_attempts
     SET status = 'CANCELLED', finished_at = now(), error_class = 'PERMANENT',
       retryable = false,
       error_json = jsonb_build_object('code', 'RUN_CANCELLED')
     WHERE id = $1 AND status = 'RUNNING'`,
    [operation.attemptId],
  );
  await transaction.query(
    `UPDATE workflow_steps
     SET status = 'CANCELLED', lease_owner = NULL, lease_expires_at = NULL,
       next_attempt_at = NULL,
       failure_json = jsonb_build_object('code', 'RUN_CANCELLED')
     WHERE id = $1`,
    [operation.operationId],
  );
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
     WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`,
    [operation.attemptId],
  );
  await transaction.query(
    `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
     WHERE operation_id = $1 AND status = 'IN_FLIGHT'`,
    [operation.operationId],
  );
  await transaction.query(
    `UPDATE workflow_steps SET status = 'CANCELLED', next_attempt_at = NULL,
       failure_json = jsonb_build_object('code', 'RUN_CANCELLED')
     WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RETRY_WAIT')`,
    [operation.runId],
  );
  await transaction.query(
    `UPDATE workflow_runs
     SET lifecycle = 'CANCELLED', wait_reason = 'NONE', finished_at = now()
     WHERE id = $1`,
    [operation.runId],
  );
  const sequence = await nextEventSequence(transaction, operation.runId);
  await transaction.query(
    `INSERT INTO audit_events
       (id, run_id, sequence, step_id, attempt_id, type, payload_json)
     VALUES ($1, $2, $3, $4, $5, 'RUN_CANCELLED', '{}'::jsonb)`,
    [randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId],
  );
  return { cancelled: true };
}

export async function settleOperationFailure(
  database: Database,
  operation: ClaimedOperation,
  failure: OperationFailure,
): Promise<
  | { retryScheduled: true; nextAttemptAt: Date }
  | { retryScheduled: false; runFailed: true }
  | { retryScheduled: false; timedOut: true }
  | { retryScheduled: false; cancelled: true }
> {
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<LockedFailureState>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid,
         ws.attempt_count, ws.max_attempts, ws.retry_initial_ms,
         ws.retry_multiplier, ws.retry_cap_ms
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       WHERE wr.id = $1 AND ws.id = $2
       FOR UPDATE OF wr, ws`,
      [operation.runId, operation.operationId],
    );
    const row = locked.rows[0];
    if (!row) throw new NotFoundError("Operation not found");
    if (
      row.lifecycle !== "OPEN" ||
      row.status !== "RUNNING" ||
      row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch ||
      !row.lease_valid
    ) {
      throw new ConflictError("Operation failure rejected by lease fencing");
    }
    if (row.control === "CANCEL_REQUESTED") {
      const cancelled = await cancelLockedOperation(transaction, operation);
      return { retryScheduled: false, ...cancelled };
    }

    const payload = { ...failure, attemptNo: operation.attemptNo };
    await transaction.query(
      `UPDATE step_attempts
       SET status = 'FAILED', finished_at = now(), error_class = $1,
         retryable = $2, error_json = $3::jsonb
       WHERE id = $4 AND status = 'RUNNING' AND epoch = $5`,
      [failure.errorClass, failure.retryable, JSON.stringify(payload), operation.attemptId, operation.leaseEpoch],
    );

    if (!row.deadline_valid) {
      const timeout = { code: "RUN_DEADLINE_EXCEEDED", cause: payload };
      await transaction.query(
        `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
         WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`,
        [operation.attemptId],
      );
      await transaction.query(
        `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
         WHERE operation_id = $1 AND status = 'IN_FLIGHT'`,
        [operation.operationId],
      );
      await transaction.query(
        `UPDATE workflow_steps
         SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL,
           next_attempt_at = NULL, completed_at = now(), failure_json = $1::jsonb
         WHERE id = $2`,
        [JSON.stringify(timeout), operation.operationId],
      );
      await transaction.query(
        `UPDATE workflow_runs
         SET lifecycle = 'TIMED_OUT', wait_reason = 'NONE', failure_json = $1::jsonb,
           finished_at = now() WHERE id = $2`,
        [JSON.stringify(timeout), operation.runId],
      );
      const sequence = await nextEventSequence(transaction, operation.runId);
      await transaction.query(
        `INSERT INTO audit_events
           (id, run_id, sequence, step_id, attempt_id, type, payload_json)
         VALUES ($1, $2, $3, $4, $5, 'RUN_TIMED_OUT', $6::jsonb)`,
        [randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId, JSON.stringify(timeout)],
      );
      return { retryScheduled: false, timedOut: true };
    }

    const canRetry = failure.retryable && row.attempt_count < row.max_attempts;
    if (canRetry) {
      await transaction.query(
        `UPDATE tool_executions SET invocation_status = 'ABANDONED', completed_at = now()
         WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`,
        [operation.attemptId],
      );
      const delayMs = retryDelayMs(row, failure.retryAfterMs);
      const due = await transaction.query<{ next_attempt_at: Date }>(
        `UPDATE workflow_steps
         SET status = 'RETRY_WAIT', lease_owner = NULL, lease_expires_at = NULL,
           next_attempt_at = LEAST(
             now() + ($1 * interval '1 millisecond'),
             (SELECT deadline_at FROM workflow_runs WHERE id = $2)
           ), failure_json = $3::jsonb
         WHERE id = $4
         RETURNING next_attempt_at`,
        [delayMs, operation.runId, JSON.stringify(payload), operation.operationId],
      );
      if (row.control === "PAUSE_REQUESTED") {
        await transaction.query(
          "UPDATE workflow_runs SET control = 'PAUSED', wait_reason = 'RETRY' WHERE id = $1",
          [operation.runId],
        );
      } else {
        await transaction.query(
          "UPDATE workflow_runs SET wait_reason = 'RETRY' WHERE id = $1",
          [operation.runId],
        );
      }
      const sequence = await nextEventSequence(transaction, operation.runId);
      await transaction.query(
        `INSERT INTO audit_events
           (id, run_id, sequence, step_id, attempt_id, type, payload_json)
         VALUES ($1, $2, $3, $4, $5, 'OPERATION_RETRY_SCHEDULED', $6::jsonb)`,
        [
          randomUUID(),
          operation.runId,
          sequence,
          operation.operationId,
          operation.attemptId,
          JSON.stringify({ ...payload, delayMs, nextAttemptAt: due.rows[0]?.next_attempt_at }),
        ],
      );
      return { retryScheduled: true, nextAttemptAt: due.rows[0]!.next_attempt_at };
    }

    const terminalFailure = {
      ...payload,
      exhausted: failure.retryable && row.attempt_count >= row.max_attempts,
    };
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
       WHERE attempt_id = $1 AND invocation_status = 'IN_FLIGHT'`,
      [operation.attemptId],
    );
    await transaction.query(
      `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
       WHERE operation_id = $1 AND status = 'IN_FLIGHT'`,
      [operation.operationId],
    );
    await transaction.query(
      `UPDATE workflow_steps
       SET status = 'FAILED', lease_owner = NULL, lease_expires_at = NULL,
         next_attempt_at = NULL, completed_at = now(), failure_json = $1::jsonb
       WHERE id = $2`,
      [JSON.stringify(terminalFailure), operation.operationId],
    );
    await transaction.query(
      `UPDATE workflow_runs
       SET lifecycle = 'FAILED', wait_reason = 'NONE', failure_json = $1::jsonb,
         finished_at = now()
       WHERE id = $2`,
      [JSON.stringify(terminalFailure), operation.runId],
    );
    const sequence = await nextEventSequence(transaction, operation.runId);
    await transaction.query(
      `INSERT INTO audit_events
         (id, run_id, sequence, step_id, attempt_id, type, payload_json)
       VALUES ($1, $2, $3, $4, $5, 'OPERATION_FAILED', $6::jsonb)`,
      [randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId, JSON.stringify(terminalFailure)],
    );
    return { retryScheduled: false, runFailed: true };
  });
}

/**
 * Repairs database-authoritative work that can no longer make progress.
 * Every mutation and replacement outbox intent is committed atomically.
 */
/**
 * Terminates an OPEN run inside the caller's transaction: fails the running attempt and
 * every open step, cancels pending approvals, marks in-flight tool executions and
 * idempotency records UNKNOWN (their outcome is ambiguous), sets the terminal lifecycle,
 * and appends one audit event. Shared by deadline expiry and budget breaches.
 */
export async function terminateRun(
  transaction: Transaction,
  runId: string,
  options: {
    lifecycle: "TIMED_OUT" | "BUDGET_EXCEEDED";
    attemptErrorClass: "TIMEOUT" | "PERMANENT";
    stepFailure: Record<string, unknown>;
    runFailure: Record<string, unknown>;
    eventType: string;
    eventPayload: Record<string, unknown>;
    stepId?: string | null;
    attemptId?: string | null;
  },
): Promise<void> {
  const stepFailure = JSON.stringify(options.stepFailure);
  await transaction.query(
    `UPDATE step_attempts SET status = 'FAILED', finished_at = now(),
       error_class = $2, retryable = false, error_json = $3::jsonb
     WHERE status = 'RUNNING' AND step_id IN
       (SELECT id FROM workflow_steps WHERE run_id = $1)`,
    [runId, options.attemptErrorClass, stepFailure],
  );
  await transaction.query(
    `UPDATE workflow_steps SET status = 'FAILED', lease_owner = NULL,
       lease_expires_at = NULL, next_attempt_at = NULL, completed_at = now(),
       failure_json = $2::jsonb
     WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING_APPROVAL')`,
    [runId, stepFailure],
  );
  await transaction.query(
    `UPDATE approvals SET status = 'CANCELLED', decision_at = now()
     WHERE run_id = $1 AND status = 'PENDING'`,
    [runId],
  );
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
     WHERE run_id = $1 AND invocation_status = 'IN_FLIGHT'`,
    [runId],
  );
  await transaction.query(
    `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
     WHERE run_id = $1 AND status = 'IN_FLIGHT'`,
    [runId],
  );
  await transaction.query(
    `UPDATE workflow_runs SET lifecycle = $2, wait_reason = 'NONE',
       failure_json = $3::jsonb, finished_at = now() WHERE id = $1`,
    [runId, options.lifecycle, JSON.stringify(options.runFailure)],
  );
  const sequence = await nextEventSequence(transaction, runId);
  await transaction.query(
    `INSERT INTO audit_events (id, run_id, sequence, step_id, attempt_id, type, payload_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomUUID(), runId, sequence, options.stepId ?? null, options.attemptId ?? null,
      options.eventType, JSON.stringify(options.eventPayload),
    ],
  );
}
