import { randomUUID } from "node:crypto";
import { type Database, type Transaction, withTransaction } from "@agentflow/db";
import { operationDeliveryId, type OperationJob } from "@agentflow/shared";
import { nextEventSequence } from "./core.js";
import { retryDelayMs, terminateRun } from "./failure.js";

export interface SchedulingRepairResult {
  expiredApprovals: number;
  expiredLeases: number;
  unknownEffects: number;
  recoveredDispatches: number;
  dueRetries: number;
  timedOutRuns: number;
  settledCancellations: number;
  failedOperations: number;
  timedOutAttempts: number;
  /** Items whose repair threw. Each one is logged and tried again on the next call. */
  failedRepairs: number;
}

export interface SchedulingRepairOptions {
  /** Items read per query. */
  batchSize?: number;
  /** Items of one kind repaired per call, so a long backlog of one kind cannot hold up the others. */
  maxItems?: number;
  /**
   * Of these deliveries, the ids (operationDeliveryId) the queue still holds. Without it every
   * overdue delivery counts as lost, which costs a duplicate delivery and never a duplicate
   * execution. It may reject when the queue cannot answer; nothing is then taken for lost.
   */
  pendingDeliveries?: (jobs: OperationJob[]) => Promise<ReadonlySet<string>>;
}

type Counts = Partial<Omit<SchedulingRepairResult, "failedRepairs">>;

/**
 * Repairs database-authoritative work after a worker lease or queue delivery is lost. A repaired
 * step never executes here: it goes back through the outbox, and a worker must claim it.
 *
 * Every item is repaired in a transaction of its own, which locks it and checks it again, so an
 * item that cannot be repaired costs only itself.
 */
export async function repairScheduling(
  database: Database,
  dispatchRecoveryMs: number,
  options: SchedulingRepairOptions = {},
): Promise<SchedulingRepairResult> {
  const { batchSize = 100, maxItems = 1_000 } = options;
  const totals: SchedulingRepairResult = {
    expiredApprovals: 0,
    expiredLeases: 0,
    unknownEffects: 0,
    recoveredDispatches: 0,
    dueRetries: 0,
    timedOutRuns: 0,
    settledCancellations: 0,
    failedOperations: 0,
    timedOutAttempts: 0,
    failedRepairs: 0,
  };

  async function repairItem(kind: string, id: string, repair: Repair): Promise<void> {
    try {
      const counts = await withTransaction(database, (transaction) => repair(transaction, id));
      for (const [name, count] of Object.entries(counts ?? {})) totals[name as keyof SchedulingRepairResult] += count;
    } catch (error) {
      totals.failedRepairs += 1;
      console.error("Scheduling repair of one item failed", { kind, id, error });
    }
  }

  for (const { kind, candidates, repair } of repairs) {
    // Ids already tried in this call: an item that fails stays a candidate and must not be read again.
    const tried: string[] = [];
    while (tried.length < maxItems) {
      const found = await database.query<{ id: string }>(candidates, [tried, batchSize]);
      for (const { id } of found.rows) {
        tried.push(id);
        await repairItem(kind, id, repair);
      }
      if (found.rows.length < batchSize) break;
    }
  }

  const tried: string[] = [];
  while (tried.length < maxItems) {
    const overdue = await database.query<OverdueDispatch>(
      `${stepsFirstSql("READY")}
       SELECT ws.id, ws.run_id, wr.workflow_version_id, ws.dispatch_generation,
         o.id AS outbox_id, o.failed_at IS NULL AS publishable
       ${overdueDispatchSql("candidate_steps")} AND ws.id <> ALL($2::uuid[])
       ORDER BY ws.created_at, ws.id LIMIT $3`,
      [dispatchRecoveryMs, tried, batchSize],
    );
    tried.push(...overdue.rows.map((row) => row.id));
    for (const row of await lostDispatches(database, overdue.rows, options.pendingDeliveries)) {
      await repairItem("dispatch", row.id, (transaction) => redispatch(transaction, row, dispatchRecoveryMs));
    }
    if (overdue.rows.length < batchSize) break;
  }
  return totals;
}

/** Repairs one item, or returns null when it no longer needs it (or another scheduler holds it). */
type Repair = (transaction: Transaction, id: string) => Promise<Counts | null>;

const expiredApprovalSql = `FROM approvals a
  JOIN workflow_runs wr ON wr.id = a.run_id
  WHERE a.status = 'PENDING' AND a.expires_at <= now() AND wr.lifecycle = 'OPEN'`;

// A run that is waiting for an approval is bounded by the approval's own expiry (R-13).
const timedOutRunSql = `FROM workflow_runs
  WHERE lifecycle = 'OPEN' AND deadline_at <= now() AND wait_reason <> 'APPROVAL'`;

const cancelledRunSql = `FROM workflow_runs
  WHERE lifecycle = 'OPEN' AND control = 'CANCEL_REQUESTED'`;

/**
 * Reads steps in one status before anything is joined to them. Left to choose, PostgreSQL may start
 * from the open runs and scan the status index once for each, which is quadratic in the backlog;
 * it does so when its statistics are older than the backlog.
 */
const stepsFirstSql = (status: string) =>
  `WITH candidate_steps AS MATERIALIZED (SELECT * FROM workflow_steps WHERE status = '${status}')`;

type StepSource = "workflow_steps" | "candidate_steps";

const expiredLeaseSql = (steps: StepSource) => `FROM ${steps} ws
  JOIN workflow_runs wr ON wr.id = ws.run_id
  WHERE wr.lifecycle = 'OPEN' AND ws.status = 'RUNNING'
    AND (ws.lease_expires_at <= now() OR EXISTS (
      SELECT 1 FROM step_attempts sa
      WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
        AND sa.status = 'RUNNING' AND sa.deadline_at <= now()
    ))`;

const dueRetrySql = (steps: StepSource) => `FROM ${steps} ws
  JOIN workflow_runs wr ON wr.id = ws.run_id
  WHERE wr.lifecycle = 'OPEN' AND wr.control = 'RUN'
    AND wr.wait_reason = 'RETRY' AND wr.deadline_at > now()
    AND ws.status = 'RETRY_WAIT' AND ws.next_attempt_at < now()`;

/**
 * Ready steps whose delivery is missing, was set aside, or was published longer ago than the
 * recovery interval ($1, in ms) without the queue confirming it since.
 */
const overdueDispatchSql = (steps: StepSource) => `FROM ${steps} ws
  JOIN workflow_runs wr ON wr.id = ws.run_id
  LEFT JOIN outbox o ON o.step_id = ws.id
    AND o.generation = ws.dispatch_generation AND o.kind = 'DISPATCH_OPERATION'
  WHERE wr.lifecycle = 'OPEN' AND wr.control = 'RUN'
    AND wr.wait_reason = 'NONE' AND wr.deadline_at > now()
    AND ws.status = 'READY'
    AND (o.id IS NULL OR o.failed_at IS NOT NULL OR (
      o.published_at IS NOT NULL AND
      GREATEST(o.published_at, o.delivery_checked_at) <= now() - ($1 * interval '1 millisecond')
    ))`;

// Runs that are over come first, so none of their steps gets a retry. Due retries come before expired
// leases, so a step makes one transition per call even when its retry delay is zero.
const repairs: ReadonlyArray<{ kind: string; candidates: string; repair: Repair }> = [
  {
    kind: "approval",
    candidates: `SELECT a.id ${expiredApprovalSql} AND a.id <> ALL($1::uuid[]) ORDER BY a.expires_at, a.id LIMIT $2`,
    repair: expireApproval,
  },
  {
    kind: "deadline",
    candidates: `SELECT id ${timedOutRunSql} AND id <> ALL($1::uuid[]) ORDER BY deadline_at, id LIMIT $2`,
    repair: timeOutRun,
  },
  {
    kind: "cancellation",
    candidates: `SELECT id ${cancelledRunSql} AND id <> ALL($1::uuid[]) ORDER BY created_at, id LIMIT $2`,
    repair: settleCancellation,
  },
  {
    kind: "retry",
    candidates: `${stepsFirstSql("RETRY_WAIT")} SELECT ws.id ${dueRetrySql("candidate_steps")} AND ws.id <> ALL($1::uuid[]) ORDER BY ws.next_attempt_at, ws.id LIMIT $2`,
    repair: releaseDueRetry,
  },
  {
    kind: "lease",
    candidates: `${stepsFirstSql("RUNNING")} SELECT ws.id ${expiredLeaseSql("candidate_steps")} AND ws.id <> ALL($1::uuid[]) ORDER BY ws.lease_expires_at, ws.id LIMIT $2`,
    repair: recoverExpiredLease,
  },
];

async function expireApproval(transaction: Transaction, id: string): Promise<Counts | null> {
  const locked = await transaction.query<{ id: string; run_id: string; step_id: string }>(
    `SELECT a.id, a.run_id, a.step_id ${expiredApprovalSql} AND a.id = $1 FOR UPDATE OF wr, a SKIP LOCKED`,
    [id],
  );
  const approval = locked.rows[0];
  if (!approval) return null;
  const failure = { code: "APPROVAL_EXPIRED", approvalId: approval.id };
  await transaction.query(
    "UPDATE approvals SET status = 'EXPIRED', decision_at = now() WHERE id = $1",
    [approval.id],
  );
  await transaction.query(
    `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
       failure_json = $1::jsonb WHERE id = $2 AND status = 'WAITING_APPROVAL'`,
    [JSON.stringify(failure), approval.step_id],
  );
  await transaction.query(
    `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
       failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
    [JSON.stringify(failure), approval.run_id],
  );
  const sequence = await nextEventSequence(transaction, approval.run_id);
  await transaction.query(
    `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
     VALUES ($1, $2, $3, $4, 'APPROVAL_EXPIRED', $5::jsonb)`,
    [randomUUID(), approval.run_id, sequence, approval.step_id, JSON.stringify(failure)],
  );
  return { expiredApprovals: 1 };
}

async function timeOutRun(transaction: Transaction, id: string): Promise<Counts | null> {
  const locked = await transaction.query(`SELECT id ${timedOutRunSql} AND id = $1 FOR UPDATE SKIP LOCKED`, [id]);
  if (locked.rowCount === 0) return null;
  const failure = { code: "RUN_DEADLINE_EXCEEDED" };
  await terminateRun(transaction, id, {
    lifecycle: "TIMED_OUT",
    attemptErrorClass: "TIMEOUT",
    stepFailure: failure,
    runFailure: failure,
    eventType: "RUN_TIMED_OUT",
    eventPayload: failure,
  });
  return { timedOutRuns: 1 };
}

async function settleCancellation(transaction: Transaction, id: string): Promise<Counts | null> {
  const locked = await transaction.query<{ id: string }>(
    `SELECT id ${cancelledRunSql} AND id = $1 FOR UPDATE SKIP LOCKED`,
    [id],
  );
  const run = locked.rows[0];
  if (!run) return null;
  await transaction.query(
    `UPDATE step_attempts SET status = 'CANCELLED', finished_at = now(),
       error_class = 'PERMANENT', retryable = false,
       error_json = jsonb_build_object('code', 'RUN_CANCELLED')
     WHERE status = 'RUNNING' AND step_id IN
       (SELECT id FROM workflow_steps WHERE run_id = $1)`,
    [run.id],
  );
  await transaction.query(
    `UPDATE workflow_steps SET status = 'CANCELLED', lease_owner = NULL,
       lease_expires_at = NULL, next_attempt_at = NULL,
       failure_json = jsonb_build_object('code', 'RUN_CANCELLED')
     WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING_APPROVAL')`,
    [run.id],
  );
  await transaction.query(
    `UPDATE approvals SET status = 'CANCELLED', decision_at = now()
     WHERE run_id = $1 AND status = 'PENDING'`,
    [run.id],
  );
  await transaction.query(
    `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
     WHERE run_id = $1 AND invocation_status = 'IN_FLIGHT'`,
    [run.id],
  );
  await transaction.query(
    `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
     WHERE run_id = $1 AND status = 'IN_FLIGHT'`,
    [run.id],
  );
  await transaction.query(
    `UPDATE workflow_runs SET lifecycle = 'CANCELLED', wait_reason = 'NONE',
       finished_at = now() WHERE id = $1`,
    [run.id],
  );
  const sequence = await nextEventSequence(transaction, run.id);
  await transaction.query(
    `INSERT INTO audit_events (id, run_id, sequence, type, payload_json)
     VALUES ($1, $2, $3, 'RUN_CANCELLED', '{}'::jsonb)`,
    [randomUUID(), run.id, sequence],
  );
  return { settledCancellations: 1 };
}

async function recoverExpiredLease(transaction: Transaction, id: string): Promise<Counts | null> {
  const locked = await transaction.query<{
    id: string;
    run_id: string;
    lease_epoch: number;
    attempt_id: string | null;
    attempt_count: number;
    max_attempts: number;
    retry_initial_ms: number;
    retry_multiplier: number;
    retry_cap_ms: number;
    attempt_timed_out: boolean;
    effect_class: string;
    tool_execution_id: string | null;
    idempotency_record_id: string | null;
  }>(
    `SELECT ws.id, ws.run_id, ws.lease_epoch,
       ws.attempt_count, ws.max_attempts, ws.retry_initial_ms,
       ws.retry_multiplier, ws.retry_cap_ms,
       ws.effect_class,
       (SELECT sa.id FROM step_attempts sa
        WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
        ORDER BY sa.started_at DESC LIMIT 1) AS attempt_id,
       (SELECT te.id FROM tool_executions te
        WHERE te.step_id = ws.id AND te.attempt_id = (
          SELECT sa.id FROM step_attempts sa
          WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
          ORDER BY sa.started_at DESC LIMIT 1
        ) AND te.invocation_status = 'IN_FLIGHT'
        LIMIT 1) AS tool_execution_id,
       (SELECT te.idempotency_record_id FROM tool_executions te
        WHERE te.step_id = ws.id AND te.attempt_id = (
          SELECT sa.id FROM step_attempts sa
          WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
          ORDER BY sa.started_at DESC LIMIT 1
        ) AND te.invocation_status = 'IN_FLIGHT'
        LIMIT 1) AS idempotency_record_id,
       EXISTS (SELECT 1 FROM step_attempts sa
         WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
           AND sa.deadline_at <= now()) AS attempt_timed_out
     ${expiredLeaseSql("workflow_steps")} AND ws.id = $1
     FOR UPDATE OF wr, ws SKIP LOCKED`,
    [id],
  );
  const row = locked.rows[0];
  if (!row) return null;
  const counted: Counts = row.attempt_timed_out ? { timedOutAttempts: 1 } : { expiredLeases: 1 };
  const code = row.attempt_timed_out ? "ATTEMPT_TIMEOUT" : "LEASE_EXPIRED";
  if (row.attempt_id) {
    await transaction.query(
      `UPDATE step_attempts
       SET status = $3, finished_at = now(), error_class = $4,
         retryable = true,
         error_json = jsonb_build_object('code', $5::text, 'epoch', $2::integer)
       WHERE id = $1 AND status = 'RUNNING'`,
      [
        row.attempt_id,
        row.lease_epoch,
        row.attempt_timed_out ? "FAILED" : "ABANDONED",
        row.attempt_timed_out ? "TIMEOUT" : "TRANSIENT",
        code,
      ],
    );
  }
  const uncertainUnsafeEffect = row.tool_execution_id !== null &&
    (row.effect_class === "UNSAFE_WRITE" || row.effect_class === "RECONCILIABLE_WRITE");
  if (uncertainUnsafeEffect) {
    const failure = { code: "EFFECT_OUTCOME_UNKNOWN", effectClass: row.effect_class };
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'UNKNOWN', completed_at = now()
       WHERE id = $1 AND invocation_status = 'IN_FLIGHT'`,
      [row.tool_execution_id],
    );
    await transaction.query(
      `UPDATE idempotency_records SET status = 'UNKNOWN', updated_at = now()
       WHERE id = $1 AND status = 'IN_FLIGHT'`,
      [row.idempotency_record_id],
    );
    await transaction.query(
      `UPDATE workflow_steps SET status = 'UNKNOWN', lease_owner = NULL,
         lease_expires_at = NULL, next_attempt_at = NULL, failure_json = $1::jsonb
       WHERE id = $2`,
      [JSON.stringify(failure), row.id],
    );
    await transaction.query(
      `UPDATE workflow_runs SET wait_reason = 'RECONCILIATION',
         control = CASE WHEN control = 'PAUSE_REQUESTED' THEN 'PAUSED' ELSE control END
       WHERE id = $1`,
      [row.run_id],
    );
    const sequence = await nextEventSequence(transaction, row.run_id);
    await transaction.query(
      `INSERT INTO audit_events
         (id, run_id, sequence, step_id, attempt_id, type, payload_json)
       VALUES ($1, $2, $3, $4, $5, 'EFFECT_OUTCOME_UNKNOWN', $6::jsonb)`,
      [randomUUID(), row.run_id, sequence, row.id, row.attempt_id, JSON.stringify(failure)],
    );
    return { ...counted, unknownEffects: 1 };
  }
  if (row.tool_execution_id) {
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'ABANDONED', completed_at = now()
       WHERE id = $1 AND invocation_status = 'IN_FLIGHT'`,
      [row.tool_execution_id],
    );
  }
  const canRetry = row.attempt_count < row.max_attempts;
  let delayMs: number | null = null;
  if (canRetry) {
    delayMs = retryDelayMs(row);
    await transaction.query(
      `UPDATE workflow_steps
       SET status = 'RETRY_WAIT', lease_owner = NULL, lease_expires_at = NULL,
         next_attempt_at = LEAST(
           now() + ($1 * interval '1 millisecond'),
           (SELECT deadline_at FROM workflow_runs WHERE id = $3)
         ),
         failure_json = jsonb_build_object('code', $2::text)
       WHERE id = $4`,
      [delayMs, code, row.run_id, row.id],
    );
    await transaction.query(
      `UPDATE workflow_runs
       SET wait_reason = 'RETRY',
         control = CASE WHEN control = 'PAUSE_REQUESTED' THEN 'PAUSED' ELSE control END
       WHERE id = $1`,
      [row.run_id],
    );
  } else {
    const failure = { code, exhausted: true, maxAttempts: row.max_attempts };
    await transaction.query(
      `UPDATE workflow_steps SET status = 'FAILED', lease_owner = NULL,
         lease_expires_at = NULL, next_attempt_at = NULL, completed_at = now(),
         failure_json = $1::jsonb WHERE id = $2`,
      [JSON.stringify(failure), row.id],
    );
    await transaction.query(
      `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
         failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
      [JSON.stringify(failure), row.run_id],
    );
  }
  const sequence = await nextEventSequence(transaction, row.run_id);
  await transaction.query(
    `INSERT INTO audit_events
       (id, run_id, sequence, step_id, attempt_id, type, payload_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      randomUUID(),
      row.run_id,
      sequence,
      row.id,
      row.attempt_id,
      code,
      JSON.stringify({ expiredEpoch: row.lease_epoch, retryScheduled: canRetry, delayMs }),
    ],
  );
  return canRetry ? counted : { ...counted, failedOperations: 1 };
}

interface DispatchRow {
  id: string;
  run_id: string;
  workflow_version_id: string;
  dispatch_generation: number;
}

async function releaseDueRetry(transaction: Transaction, id: string): Promise<Counts | null> {
  const locked = await transaction.query<DispatchRow>(
    `SELECT ws.id, ws.run_id, wr.workflow_version_id, ws.dispatch_generation
     ${dueRetrySql("workflow_steps")} AND ws.id = $1 FOR UPDATE OF wr, ws SKIP LOCKED`,
    [id],
  );
  const row = locked.rows[0];
  if (!row) return null;
  await transaction.query("UPDATE workflow_steps SET status = 'READY', next_attempt_at = NULL WHERE id = $1", [row.id]);
  await transaction.query("UPDATE workflow_runs SET wait_reason = 'NONE' WHERE id = $1", [row.run_id]);
  await dispatchNextGeneration(transaction, row, "RETRY_DUE");
  return { dueRetries: 1 };
}

interface OverdueDispatch extends DispatchRow {
  outbox_id: string | null;
  publishable: boolean;
}

/** The overdue dispatches no queue holds any more. Marks the others as checked. */
async function lostDispatches(
  database: Database,
  overdue: OverdueDispatch[],
  pendingDeliveries: SchedulingRepairOptions["pendingDeliveries"],
): Promise<OverdueDispatch[]> {
  const published = overdue.filter((row) => row.outbox_id !== null && row.publishable);
  if (!pendingDeliveries || published.length === 0) return overdue;
  let pending: ReadonlySet<string>;
  try {
    pending = await pendingDeliveries(published.map((row) => operationJob(row)));
  } catch (error) {
    // A queue that cannot answer may still hold every job. Ask again next time.
    console.error("The queue could not say which deliveries it still holds", error);
    return overdue.filter((row) => !published.includes(row));
  }
  const held = published.filter((row) => pending.has(operationDeliveryId(operationJob(row))));
  if (held.length > 0) {
    await database.query(
      "UPDATE outbox SET delivery_checked_at = now() WHERE id = ANY($1::uuid[])",
      [held.map((row) => row.outbox_id)],
    );
  }
  return overdue.filter((row) => !held.includes(row));
}

async function redispatch(
  transaction: Transaction,
  lost: DispatchRow,
  dispatchRecoveryMs: number,
): Promise<Counts | null> {
  // The generation is part of the check: another scheduler may have replaced this delivery already.
  const locked = await transaction.query(
    `SELECT ws.id ${overdueDispatchSql("workflow_steps")} AND ws.id = $2 AND ws.dispatch_generation = $3
     FOR UPDATE OF wr, ws SKIP LOCKED`,
    [dispatchRecoveryMs, lost.id, lost.dispatch_generation],
  );
  if (locked.rowCount === 0) return null;
  await dispatchNextGeneration(transaction, lost, "DISPATCH_RECOVERED");
  return { recoveredDispatches: 1 };
}

function operationJob(row: DispatchRow): OperationJob {
  return {
    runId: row.run_id,
    operationId: row.id,
    workflowVersionId: row.workflow_version_id,
    dispatchGeneration: row.dispatch_generation,
  };
}

async function dispatchNextGeneration(transaction: Transaction, row: DispatchRow, eventType: string): Promise<void> {
  const job = operationJob({ ...row, dispatch_generation: row.dispatch_generation + 1 });
  await transaction.query(
    "UPDATE workflow_steps SET dispatch_generation = $1 WHERE id = $2",
    [job.dispatchGeneration, row.id],
  );
  await transaction.query(
    `INSERT INTO outbox (id, run_id, step_id, generation, kind, payload_json)
     VALUES ($1, $2, $3, $4, 'DISPATCH_OPERATION', $5::jsonb)`,
    [randomUUID(), row.run_id, row.id, job.dispatchGeneration, JSON.stringify(job)],
  );
  const sequence = await nextEventSequence(transaction, row.run_id);
  await transaction.query(
    `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      randomUUID(),
      row.run_id,
      sequence,
      row.id,
      eventType,
      JSON.stringify({ dispatchGeneration: job.dispatchGeneration }),
    ],
  );
}
