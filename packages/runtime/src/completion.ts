import { randomUUID } from "node:crypto";
import { type Database, withTransaction } from "@agentflow/db";
import {
  setExecutionSpanAttributes,
  tracer,
  type WorkflowDefinition,
  workflowDefinitionSchema,
} from "@agentflow/shared";
import type { ClaimedOperation } from "./claims.js";
import { allowsClaimedWork, type ExecutionFaultHooks, materializeStep, nextEventSequence } from "./core.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { cancelLockedOperation } from "./failure.js";

export function executeDeterministicOperation(
  operation: ClaimedOperation,
): Record<string, unknown> {
  if (operation.handler === "generate-summary") {
    const entries = Object.entries(operation.input)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${String(value)}`);
    return { summary: entries.join("; "), source: operation.input };
  }
  if (operation.handler === "finalize") {
    return { finalized: true, result: operation.input };
  }
  throw new Error(`Unsupported deterministic handler: ${operation.handler}`);
}

export async function completeOperation(
  database: Database,
  operation: ClaimedOperation,
  output: Record<string, unknown>,
  faultHooks?: ExecutionFaultHooks,
) {
  return tracer.startActiveSpan("agentflow.operation.complete", async (span) => {
    try {
      setExecutionSpanAttributes(span, {
        runId: operation.runId,
        workflowVersionId: operation.workflowVersionId,
        stepId: operation.operationId,
        stepKey: operation.nodeKey,
        stepKind: operation.kind,
        attemptId: operation.attemptId,
        attemptNumber: operation.attemptNo,
        leaseEpoch: operation.leaseEpoch,
      });
      await faultHooks?.hit("completion-start", operation);
      const completion = await withTransaction(database, async (transaction) => {
        const locked = await transaction.query<{
          lifecycle: string;
          control: string;
          deadline_valid: boolean;
          state_revision: number;
          current_checkpoint_id: string;
          workflow_version_id: string;
          definition_json: WorkflowDefinition;
          status: string;
          lease_owner: string | null;
          lease_epoch: number;
          lease_valid: boolean;
          position: number;
          max_attempts: number;
          retry_initial_ms: number;
          retry_multiplier: number;
          retry_cap_ms: number;
        }>(
          `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
             wr.state_revision, wr.current_checkpoint_id,
             wr.workflow_version_id, wv.definition_json, ws.status,
             ws.lease_owner, ws.lease_epoch,
             (ws.lease_expires_at > now()) AS lease_valid, ws.position,
             ws.max_attempts, ws.retry_initial_ms, ws.retry_multiplier, ws.retry_cap_ms
           FROM workflow_runs wr
           JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
           JOIN workflow_steps ws ON ws.run_id = wr.id
           WHERE wr.id = $1 AND ws.id = $2
           FOR UPDATE OF wr, ws`,
          [operation.runId, operation.operationId],
        );
        const row = locked.rows[0];
        if (!row) throw new NotFoundError("Operation not found");
        if (row.control === "CANCEL_REQUESTED" && row.lifecycle === "OPEN") {
          return cancelLockedOperation(transaction, operation);
        }
        if (
          row.lifecycle !== "OPEN" ||
          !allowsClaimedWork(row.control) ||
          !row.deadline_valid ||
          row.status !== "RUNNING" ||
          row.lease_owner !== operation.workerId ||
          row.lease_epoch !== operation.leaseEpoch ||
          !row.lease_valid
        ) {
          throw new ConflictError("Operation completion rejected by lease fencing");
        }

        const attemptUpdate = await transaction.query(
          `UPDATE step_attempts SET status = 'SUCCEEDED', finished_at = now()
           WHERE id = $1 AND status = 'RUNNING' AND epoch = $2`,
          [operation.attemptId, operation.leaseEpoch],
        );
        if (attemptUpdate.rowCount !== 1) {
          throw new ConflictError("Attempt is no longer authoritative");
        }
        if (operation.kind === "TOOL") {
          const receiverId = output.receiverId;
          const receipt = output.receipt;
          if (
            typeof receiverId !== "string" || receiverId.length === 0 ||
            receipt === null || typeof receipt !== "object" || Array.isArray(receipt)
          ) {
            throw new ConflictError("Tool completion is missing receiver evidence");
          }
          const execution = await transaction.query<{ id: string; idempotency_record_id: string }>(
            `SELECT id, idempotency_record_id FROM tool_executions
             WHERE attempt_id = $1 AND step_id = $2 AND invocation_status = 'IN_FLIGHT'
             FOR UPDATE`,
            [operation.attemptId, operation.operationId],
          );
          const executionRow = execution.rows[0];
          if (!executionRow) throw new ConflictError("Tool invocation is no longer authoritative");
          await transaction.query(
            `UPDATE tool_executions SET invocation_status = 'SUCCEEDED', receiver_id = $1,
               receipt_json = $2::jsonb, completed_at = now() WHERE id = $3`,
            [receiverId, JSON.stringify(receipt), executionRow.id],
          );
          await transaction.query(
            `UPDATE idempotency_records SET status = 'SUCCEEDED', result_json = $1::jsonb,
               receipt_json = $2::jsonb, updated_at = now() WHERE id = $3`,
            [JSON.stringify(output), JSON.stringify(receipt), executionRow.idempotency_record_id],
          );
        }
        await faultHooks?.hit("before-checkpoint-commit", operation);
        await transaction.query(
          `UPDATE workflow_steps
           SET status = 'SUCCEEDED', accepted_output_json = $1::jsonb,
             completed_at = now(), lease_owner = NULL, lease_expires_at = NULL,
             next_attempt_at = NULL, failure_json = NULL
           WHERE id = $2`,
          [JSON.stringify(output), operation.operationId],
        );

        const definition = workflowDefinitionSchema.parse(row.definition_json);
        const nextDefinition = definition.steps[row.position + 1];
        const revision = row.state_revision + 1;
        const checkpointId = randomUUID();
        let successorId: string | null = null;
        let approvalId: string | null = null;
        if (nextDefinition) {
          const successor = await materializeStep(transaction, {
            runId: operation.runId,
            workflowVersionId: row.workflow_version_id,
            position: row.position + 1,
            definition: nextDefinition,
            stepInput: output,
            policy: {
              maxAttempts: row.max_attempts,
              initialBackoffMs: row.retry_initial_ms,
              multiplier: row.retry_multiplier,
              maxBackoffMs: row.retry_cap_ms,
            },
            control: row.control === "PAUSE_REQUESTED" ? "PAUSED" : row.control,
          });
          successorId = successor.stepId;
          approvalId = successor.approvalId;
        }
        await transaction.query(
          `INSERT INTO checkpoints
             (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
           VALUES ($1, $2, $3, $4, $5, $6, 'OPERATION_SUCCEEDED', $7::jsonb)`,
          [
            checkpointId,
            operation.runId,
            revision,
            row.current_checkpoint_id,
            row.workflow_version_id,
            nextDefinition?.key ?? null,
            JSON.stringify({
              completedOperation: operation.operationId,
              acceptedOutput: output,
              nextOperation: successorId,
              approvalId,
            }),
          ],
        );

        if (nextDefinition) {
          await transaction.query(
            `UPDATE workflow_runs
             SET current_checkpoint_id = $1, state_revision = $2,
               control = CASE WHEN control = 'PAUSE_REQUESTED' THEN 'PAUSED' ELSE control END
             WHERE id = $3`,
            [checkpointId, revision, operation.runId],
          );
        } else {
          await transaction.query(
            `UPDATE workflow_runs
             SET current_checkpoint_id = $1, state_revision = $2,
               lifecycle = 'SUCCEEDED', control = 'RUN', wait_reason = 'NONE',
               finished_at = now()
             WHERE id = $3`,
            [checkpointId, revision, operation.runId],
          );
        }

        const sequence = await nextEventSequence(transaction, operation.runId);
        await transaction.query(
          `INSERT INTO audit_events
             (id, run_id, sequence, step_id, attempt_id, type, payload_json)
           VALUES ($1, $2, $3, $4, $5, 'OPERATION_SUCCEEDED', $6::jsonb)`,
          [
            randomUUID(),
            operation.runId,
            sequence,
            operation.operationId,
            operation.attemptId,
            JSON.stringify({ checkpointId, successorId, approvalId }),
          ],
        );
        return { checkpointId, successorId, runCompleted: successorId === null };
      });
      await faultHooks?.hit("after-checkpoint-commit", operation);
      return completion;
    } finally {
      span.end();
    }
  });
}
