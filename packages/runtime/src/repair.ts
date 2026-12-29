import { randomUUID } from "node:crypto";
import { type Database, withTransaction } from "@agentflow/db";
import type { OperationJob } from "@agentflow/shared";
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
}

export async function repairScheduling(
  database: Database,
  dispatchRecoveryMs: number,
  batchSize = 25,
): Promise<SchedulingRepairResult> {
  return withTransaction(database, async (transaction) => {
    let expiredLeases = 0;
    let expiredApprovals = 0;
    let unknownEffects = 0;
    let recoveredDispatches = 0;
    let dueRetries = 0;
    let timedOutRuns = 0;
    let settledCancellations = 0;
    let failedOperations = 0;
    let timedOutAttempts = 0;

    const approvals = await transaction.query<{ id: string; run_id: string; step_id: string }>(
      `SELECT a.id, a.run_id, a.step_id
       FROM approvals a
       JOIN workflow_runs wr ON wr.id = a.run_id
       WHERE a.status = 'PENDING' AND a.expires_at <= now()
         AND wr.lifecycle = 'OPEN' AND wr.deadline_at > now()
       ORDER BY a.expires_at, a.id LIMIT $1
       FOR UPDATE OF wr, a SKIP LOCKED`,
      [batchSize],
    );
    for (const approval of approvals.rows) {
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
      expiredApprovals += 1;
    }

    const timedOut = await transaction.query<{ id: string }>(
      `SELECT id FROM workflow_runs
       WHERE lifecycle = 'OPEN' AND deadline_at <= now()
       ORDER BY deadline_at, id LIMIT $1
       FOR UPDATE`,
      [batchSize],
    );
    for (const run of timedOut.rows) {
      const failure = { code: "RUN_DEADLINE_EXCEEDED" };
      await terminateRun(transaction, run.id, {
        lifecycle: "TIMED_OUT",
        attemptErrorClass: "TIMEOUT",
        stepFailure: failure,
        runFailure: failure,
        eventType: "RUN_TIMED_OUT",
        eventPayload: failure,
      });
      timedOutRuns += 1;
    }

    const cancellations = await transaction.query<{ id: string }>(
      `SELECT id FROM workflow_runs
       WHERE lifecycle = 'OPEN' AND control = 'CANCEL_REQUESTED'
       ORDER BY created_at, id LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const run of cancellations.rows) {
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
      settledCancellations += 1;
    }

    const expired = await transaction.query<{
      id: string;
      run_id: string;
      control: string;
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
      `SELECT ws.id, ws.run_id, wr.control, ws.lease_epoch,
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
       FROM workflow_steps ws
       JOIN workflow_runs wr ON wr.id = ws.run_id
       WHERE wr.lifecycle = 'OPEN' AND ws.status = 'RUNNING'
         AND (ws.lease_expires_at <= now() OR EXISTS (
           SELECT 1 FROM step_attempts sa
           WHERE sa.step_id = ws.id AND sa.epoch = ws.lease_epoch
             AND sa.status = 'RUNNING' AND sa.deadline_at <= now()
         ))
       ORDER BY ws.lease_expires_at, ws.id
       LIMIT $1
       FOR UPDATE OF wr, ws SKIP LOCKED`,
      [batchSize],
    );

    for (const row of expired.rows) {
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
        unknownEffects += 1;
        if (row.attempt_timed_out) timedOutAttempts += 1;
        else expiredLeases += 1;
        continue;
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
        delayMs = retryDelayMs({
          lifecycle: "OPEN",
          control: row.control,
          deadline_valid: true,
          status: "RUNNING",
          lease_owner: null,
          lease_epoch: row.lease_epoch,
          lease_valid: false,
          attempt_count: row.attempt_count,
          max_attempts: row.max_attempts,
          retry_initial_ms: row.retry_initial_ms,
          retry_multiplier: row.retry_multiplier,
          retry_cap_ms: row.retry_cap_ms,
        });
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
        failedOperations += 1;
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
      if (row.attempt_timed_out) timedOutAttempts += 1;
      else expiredLeases += 1;
    }

    const due = await transaction.query<{
      id: string;
      run_id: string;
      workflow_version_id: string;
      dispatch_generation: number;
    }>(
      `SELECT ws.id, ws.run_id, wr.workflow_version_id, ws.dispatch_generation
       FROM workflow_steps ws
       JOIN workflow_runs wr ON wr.id = ws.run_id
       WHERE wr.lifecycle = 'OPEN' AND wr.control = 'RUN'
         AND wr.wait_reason = 'RETRY' AND wr.deadline_at > now()
         AND ws.status = 'RETRY_WAIT' AND ws.next_attempt_at < now()
       ORDER BY ws.next_attempt_at, ws.id LIMIT $1
       FOR UPDATE OF wr, ws SKIP LOCKED`,
      [batchSize],
    );
    for (const row of due.rows) {
      const generation = row.dispatch_generation + 1;
      await transaction.query(
        `UPDATE workflow_steps SET status = 'READY', next_attempt_at = NULL,
           dispatch_generation = $1 WHERE id = $2`,
        [generation, row.id],
      );
      await transaction.query("UPDATE workflow_runs SET wait_reason = 'NONE' WHERE id = $1", [row.run_id]);
      const job: OperationJob = {
        runId: row.run_id,
        operationId: row.id,
        workflowVersionId: row.workflow_version_id,
        dispatchGeneration: generation,
      };
      await transaction.query(
        `INSERT INTO outbox (id, run_id, step_id, generation, kind, payload_json)
         VALUES ($1, $2, $3, $4, 'DISPATCH_OPERATION', $5::jsonb)`,
        [randomUUID(), row.run_id, row.id, generation, JSON.stringify(job)],
      );
      const sequence = await nextEventSequence(transaction, row.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'RETRY_DUE', $5::jsonb)`,
        [randomUUID(), row.run_id, sequence, row.id, JSON.stringify({ dispatchGeneration: generation })],
      );
      dueRetries += 1;
    }

    const stranded = await transaction.query<{
      id: string;
      run_id: string;
      workflow_version_id: string;
      dispatch_generation: number;
    }>(
      `SELECT ws.id, ws.run_id, wr.workflow_version_id, ws.dispatch_generation
       FROM workflow_steps ws
       JOIN workflow_runs wr ON wr.id = ws.run_id
       LEFT JOIN outbox current_dispatch
         ON current_dispatch.step_id = ws.id
        AND current_dispatch.generation = ws.dispatch_generation
        AND current_dispatch.kind = 'DISPATCH_OPERATION'
       WHERE wr.lifecycle = 'OPEN' AND wr.control = 'RUN'
         AND wr.wait_reason = 'NONE' AND wr.deadline_at > now()
         AND ws.status = 'READY'
         AND (
           current_dispatch.id IS NULL OR
           (current_dispatch.published_at IS NOT NULL AND
            current_dispatch.published_at <= now() - ($1 * interval '1 millisecond'))
         )
       ORDER BY ws.created_at, ws.id
       LIMIT $2
       FOR UPDATE OF wr, ws SKIP LOCKED`,
      [dispatchRecoveryMs, batchSize],
    );

    for (const row of stranded.rows) {
      const generation = row.dispatch_generation + 1;
      await transaction.query(
        "UPDATE workflow_steps SET dispatch_generation = $1 WHERE id = $2",
        [generation, row.id],
      );
      const job: OperationJob = {
        runId: row.run_id,
        operationId: row.id,
        workflowVersionId: row.workflow_version_id,
        dispatchGeneration: generation,
      };
      await transaction.query(
        `INSERT INTO outbox
           (id, run_id, step_id, generation, kind, payload_json)
         VALUES ($1, $2, $3, $4, 'DISPATCH_OPERATION', $5::jsonb)`,
        [randomUUID(), row.run_id, row.id, generation, JSON.stringify(job)],
      );
      const sequence = await nextEventSequence(transaction, row.run_id);
      await transaction.query(
        `INSERT INTO audit_events
           (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'DISPATCH_RECOVERED', $5::jsonb)`,
        [randomUUID(), row.run_id, sequence, row.id, JSON.stringify({ dispatchGeneration: generation })],
      );
      recoveredDispatches += 1;
    }

    return {
      expiredApprovals,
      expiredLeases,
      unknownEffects,
      recoveredDispatches,
      dueRetries,
      timedOutRuns,
      settledCancellations,
      failedOperations,
      timedOutAttempts,
    };
  });
}
