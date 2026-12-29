import { randomUUID } from "node:crypto";
import { type Database, withTransaction } from "@agentflow/db";
import type { OperationJob } from "@agentflow/shared";
import { nextEventSequence, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { loadRun } from "./runs.js";

export type RunControlCommand = "pause" | "resume" | "cancel";

export async function controlRun(
  database: Database,
  tenant: TenantScope,
  runId: string,
  command: RunControlCommand,
) {
  return withTransaction(database, async (transaction) => {
    const runResult = await transaction.query<{
      lifecycle: string;
      control: string;
      wait_reason: string;
      state_revision: number;
      current_checkpoint_id: string;
      workflow_version_id: string;
    }>(
      `SELECT wr.lifecycle, wr.control, wr.wait_reason, wr.state_revision,
         wr.current_checkpoint_id, wr.workflow_version_id
       FROM workflow_runs wr
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       JOIN workflows w ON w.id = wv.workflow_id
       WHERE wr.id = $1 AND w.owner_id = $2 FOR UPDATE OF wr`,
      [runId, tenant.ownerId],
    );
    const run = runResult.rows[0];
    if (!run) throw new NotFoundError("Run not found");
    if (run.lifecycle !== "OPEN") throw new ConflictError("Terminal run cannot be controlled");

    const steps = await transaction.query<{ id: string; status: string; dispatch_generation: number }>(
      `SELECT id, status, dispatch_generation FROM workflow_steps
       WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RUNNING', 'RETRY_WAIT', 'WAITING_APPROVAL')
       ORDER BY position FOR UPDATE`,
      [runId],
    );
    const running = steps.rows.find((step) => step.status === "RUNNING");
    let nextControl = run.control;
    let eventType: string;

    if (command === "pause") {
      if (run.control === "CANCEL_REQUESTED") throw new ConflictError("Cancellation is already requested");
      nextControl = running ? "PAUSE_REQUESTED" : "PAUSED";
      eventType = nextControl === "PAUSED" ? "RUN_PAUSED" : "RUN_PAUSE_REQUESTED";
    } else if (command === "resume") {
      if (run.control !== "PAUSED" && run.control !== "PAUSE_REQUESTED") {
        throw new ConflictError("Run is not paused");
      }
      nextControl = "RUN";
      eventType = "RUN_RESUMED";
      for (const step of steps.rows.filter((candidate) => candidate.status === "READY")) {
        const generation = step.dispatch_generation + 1;
        await transaction.query(
          "UPDATE workflow_steps SET dispatch_generation = $1 WHERE id = $2",
          [generation, step.id],
        );
        const job: OperationJob = {
          runId,
          operationId: step.id,
          workflowVersionId: run.workflow_version_id,
          dispatchGeneration: generation,
        };
        await transaction.query(
          `INSERT INTO outbox (id, run_id, step_id, generation, kind, payload_json)
           VALUES ($1, $2, $3, $4, 'DISPATCH_OPERATION', $5::jsonb)`,
          [randomUUID(), runId, step.id, generation, JSON.stringify(job)],
        );
      }
    } else {
      nextControl = "CANCEL_REQUESTED";
      eventType = "RUN_CANCEL_REQUESTED";
      if (!running) {
        await transaction.query(
          `UPDATE workflow_steps SET status = 'CANCELLED', next_attempt_at = NULL,
             failure_json = jsonb_build_object('code', 'RUN_CANCELLED')
           WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RETRY_WAIT', 'WAITING_APPROVAL')`,
          [runId],
        );
        await transaction.query(
          `UPDATE approvals SET status = 'CANCELLED', decision_at = now()
           WHERE run_id = $1 AND status = 'PENDING'`,
          [runId],
        );
        await transaction.query(
          `UPDATE workflow_runs SET lifecycle = 'CANCELLED', control = $2,
             wait_reason = 'NONE', finished_at = now()
           WHERE id = $1`,
          [runId, nextControl],
        );
        eventType = "RUN_CANCELLED";
      }
    }

    if (!(command === "cancel" && !running)) {
      await transaction.query("UPDATE workflow_runs SET control = $2 WHERE id = $1", [runId, nextControl]);
    }
    const current = await transaction.query<{
      lifecycle: string;
      control: string;
      wait_reason: string;
    }>(
      "SELECT lifecycle, control, wait_reason FROM workflow_runs WHERE id = $1",
      [runId],
    );
    const checkpointId = randomUUID();
    const revision = run.state_revision + 1;
    const parentCheckpoint = await transaction.query<{
      cursor: string | null;
      snapshot_json: Record<string, unknown>;
    }>(
      "SELECT cursor, snapshot_json FROM checkpoints WHERE id = $1",
      [run.current_checkpoint_id],
    );
    const parent = parentCheckpoint.rows[0];
    await transaction.query(
      `INSERT INTO checkpoints
         (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        checkpointId,
        runId,
        revision,
        run.current_checkpoint_id,
        run.workflow_version_id,
        parent?.cursor ?? null,
        eventType,
        JSON.stringify({ ...(parent?.snapshot_json ?? {}), control: { command, ...current.rows[0] } }),
      ],
    );
    await transaction.query(
      `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2
       WHERE id = $3`,
      [checkpointId, revision, runId],
    );
    const sequence = await nextEventSequence(transaction, runId);
    await transaction.query(
      `INSERT INTO audit_events (id, run_id, sequence, type, payload_json)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [randomUUID(), runId, sequence, eventType, JSON.stringify({ previousControl: run.control, control: nextControl })],
    );
    return loadRun(transaction, runId);
  });
}
