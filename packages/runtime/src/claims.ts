import { randomUUID } from "node:crypto";
import { type Database, withTransaction } from "@agentflow/db";
import { type OperationJob, operationJobSchema } from "@agentflow/shared";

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
}

export async function claimOperation(
  database: Database,
  rawJob: OperationJob,
  workerId: string,
  leaseMs: number,
  attemptTimeoutMs = leaseMs,
): Promise<ClaimedOperation | null> {
  const job = operationJobSchema.parse(rawJob);
  return withTransaction(database, async (transaction) => {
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
    }>(
      `SELECT wr.id AS run_id, ws.id AS operation_id,
         wr.workflow_version_id, wr.lifecycle, wr.control, wr.wait_reason,
         (wr.deadline_at > now()) AS deadline_valid, ws.status,
         ws.dispatch_generation, ws.attempt_count, ws.lease_epoch,
         ws.node_key, ws.kind, ws.handler, ws.effect_class, ws.tool_version,
         ws.position, ws.input_json, ws.agent_config_json, wr.max_tokens, wr.max_cost_usd
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       WHERE wr.id = $1 AND ws.id = $2
       FOR UPDATE OF wr, ws`,
      [job.runId, job.operationId],
    );
    const row = result.rows[0];
    if (
      !row ||
      row.workflow_version_id !== job.workflowVersionId ||
      row.lifecycle !== "OPEN" ||
      row.control !== "RUN" ||
      row.wait_reason !== "NONE" ||
      !row.deadline_valid ||
      row.status !== "READY" ||
      row.dispatch_generation !== job.dispatchGeneration
    ) {
      return null;
    }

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
         (id, step_id, attempt_no, epoch, worker_id, status, deadline_at)
       VALUES ($1, $2, $3, $4, $5, 'RUNNING', now() + ($6 * interval '1 millisecond'))`,
      [attemptId, row.operation_id, attemptNo, leaseEpoch, workerId, attemptTimeoutMs],
    );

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
    };
  });
}

export async function renewOperationLease(
  database: Database,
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
