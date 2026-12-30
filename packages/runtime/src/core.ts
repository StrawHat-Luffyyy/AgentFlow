import { createHash, randomUUID } from "node:crypto";
import { one, withTenantTransaction, type Database, type Transaction } from "@agentflow/db";
import { canonicalJson, type OperationJob, type WorkflowStepDefinition } from "@agentflow/shared";
import type { ClaimedOperation } from "./claims.js";
import { NotFoundError } from "./errors.js";

export type ExecutionFaultBoundary =
  | "before-operation"
  | "after-provider-response"
  | "after-llm-journal-commit"
  | "after-receiver-commit"
  | "completion-start"
  | "before-checkpoint-commit"
  | "after-checkpoint-commit";

export interface ExecutionFaultHooks {
  /** `detail.turn` is set at the per-LLM-call boundaries of an agent loop (1-based). */
  hit(boundary: ExecutionFaultBoundary, operation: ClaimedOperation, detail?: { turn?: number }): void | Promise<void>;
}

export function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Distinct LLM providers used by AGENT steps of a workflow version (sorted; empty when none). */
export function agentProvidersSql(versionAlias: string): string {
  return `COALESCE((SELECT array_agg(DISTINCT step->>'provider' ORDER BY step->>'provider')
    FROM jsonb_array_elements(${versionAlias}.definition_json->'steps') step
    WHERE step->>'kind' = 'AGENT'), '{}'::text[])`;
}

interface StepPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  multiplier: number;
  maxBackoffMs: number;
}

export async function materializeStep(
  transaction: Transaction,
  input: {
    runId: string;
    workflowVersionId: string;
    position: number;
    definition: WorkflowStepDefinition;
    stepInput: Record<string, unknown>;
    policy: StepPolicy;
    control: string;
  },
): Promise<{ stepId: string; approvalId: string | null }> {
  const stepId = randomUUID();
  const waitingForApproval = input.definition.kind === "APPROVAL";
  await transaction.query(
      `INSERT INTO workflow_steps
       (id, run_id, node_key, position, kind, handler, effect_class, tool_version,
        status, input_json, max_attempts, retry_initial_ms, retry_multiplier, retry_cap_ms,
        agent_config_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15::jsonb)`,
    [
      stepId,
      input.runId,
      input.definition.key,
      input.position,
      input.definition.kind,
      input.definition.handler,
      input.definition.kind === "TOOL" || input.definition.kind === "REMOTE" ? input.definition.effectClass : "PURE",
      input.definition.kind === "TOOL" ? input.definition.toolVersion : "1",
      waitingForApproval ? "WAITING_APPROVAL" : "READY",
      JSON.stringify(input.stepInput),
      input.policy.maxAttempts,
      input.policy.initialBackoffMs,
      input.policy.multiplier,
      input.policy.maxBackoffMs,
      input.definition.kind === "AGENT" ? JSON.stringify({
        provider: input.definition.provider,
        model: input.definition.model,
        instructions: input.definition.instructions,
        allowedTools: input.definition.allowedTools,
        maxTurns: input.definition.maxTurns,
        ...(input.definition.maxOutputTokens === undefined
          ? {} : { maxOutputTokens: input.definition.maxOutputTokens }),
        ...(input.definition.outputKey === undefined
          ? {} : { outputKey: input.definition.outputKey }),
        ...(input.definition.inputs === undefined
          ? {} : { inputs: input.definition.inputs }),
        ...(input.definition.temperature === undefined
          ? {} : { temperature: input.definition.temperature }),
        ...(input.definition.seed === undefined ? {} : { seed: input.definition.seed }),
      }) : null,
    ],
  );

  if (input.definition.kind === "APPROVAL") {
    const approvalId = randomUUID();
    const payload = input.stepInput;
    const proposal = { stepKey: input.definition.key, payload };
    await transaction.query(
      `INSERT INTO approvals
       (id, run_id, step_id, generation, status, proposal_json, proposal_hash,
          payload_json, payload_hash, reviewer_role, expires_at)
       VALUES ($1, $2, $3, 1, 'PENDING', $4::jsonb, $5, $6::jsonb, $7, $8,
         now() + ($9 * interval '1 millisecond'))`,
      [
        approvalId,
        input.runId,
        stepId,
        JSON.stringify(proposal),
        hash(proposal),
        JSON.stringify(payload),
        hash(payload),
        input.definition.reviewerRole,
        input.definition.expiresAfterMs,
      ],
    );
    await transaction.query(
      "UPDATE workflow_runs SET wait_reason = 'APPROVAL' WHERE id = $1",
      [input.runId],
    );
    return { stepId, approvalId };
  }

  if (input.control === "RUN") {
    const job: OperationJob = {
      runId: input.runId,
      operationId: stepId,
      workflowVersionId: input.workflowVersionId,
      dispatchGeneration: 1,
    };
    await queueDelivery(transaction, job);
  }
  return { stepId, approvalId: null };
}

export async function nextEventSequence(transaction: Transaction, runId: string): Promise<number> {
  const result = await transaction.query<{ next_sequence: number }>(
    "SELECT COALESCE(MAX(sequence), 0)::integer + 1 AS next_sequence FROM audit_events WHERE run_id = $1",
    [runId],
  );
  return result.rows[0]?.next_sequence ?? 1;
}

export type Queryable = Pick<Database, "query"> | Pick<Transaction, "query">;

/**
 * The environment a request acts in, and the organisation that has it. Every exported function that
 * takes a resource id from a caller also takes this and applies it in SQL, so a route cannot reach
 * another tenant's data by omission.
 */
export interface TenantScope {
  orgId: string;
  environmentId: string;
}

/**
 * Makes a function run inside its tenant, so that row-level security backs the tenant predicate in
 * its SQL. Every exported function that takes a TenantScope is one of these, or opens its own
 * transaction with `withTenantTransaction`.
 */
export function asTenant<Rest extends unknown[], Result>(
  work: (database: Transaction, tenant: TenantScope, ...rest: Rest) => Promise<Result>,
) {
  return (database: Database, tenant: TenantScope, ...rest: Rest): Promise<Result> =>
    withTenantTransaction(database, tenant.environmentId, (transaction) => work(transaction, tenant, ...rest));
}

/** The environment of a principal's personal organisation, created the first time it is asked for. */
export async function personalTenant(database: Queryable, principalId: string): Promise<TenantScope> {
  const { id } = await one<{ id: string }>(database, "SELECT agentflow_personal_environment($1) AS id", [principalId]);
  // A second statement: the first one's snapshot does not include an environment it created.
  return one<TenantScope>(database, `SELECT org_id AS "orgId", id AS "environmentId" FROM environments WHERE id = $1`, [id]);
}

/** 404s unless the run belongs to the tenant. A run's tenant is immutable, so the answer cannot go stale. */
export async function assertRunOwned(database: Queryable, tenant: TenantScope, runId: string): Promise<void> {
  const owned = await database.query(
    "SELECT 1 FROM workflow_runs WHERE id = $1 AND environment_id = $2",
    [runId, tenant.environmentId],
  );
  if (owned.rowCount === 0) throw new NotFoundError("Run not found");
}

export interface DispatchRow {
  id: string;
  run_id: string;
  workflow_version_id: string;
  dispatch_generation: number;
}

export function operationJob(row: DispatchRow): OperationJob {
  return {
    runId: row.run_id,
    operationId: row.id,
    workflowVersionId: row.workflow_version_id,
    dispatchGeneration: row.dispatch_generation,
  };
}

/** Asks the dispatcher to deliver a step. A remote step gets no delivery: customer workers claim it from PostgreSQL. */
export async function queueDelivery(transaction: Transaction, job: OperationJob, delayMs = 0): Promise<void> {
  await transaction.query(
    `INSERT INTO outbox (id, run_id, step_id, generation, kind, payload_json, available_at)
     SELECT $1, $2, id, $4, 'DISPATCH_OPERATION', $5::jsonb, now() + $6 * interval '1 millisecond'
     FROM workflow_steps WHERE id = $3 AND kind <> 'REMOTE'`,
    [randomUUID(), job.runId, job.operationId, job.dispatchGeneration, JSON.stringify(job), delayMs],
  );
}

/** Replaces a step's delivery. The queue ignores a second job with one id, so a new delivery needs a new generation. */
export async function dispatchNextGeneration(
  transaction: Transaction, row: DispatchRow, eventType: string, options: { delayMs?: number } = {},
): Promise<void> {
  const job = operationJob({ ...row, dispatch_generation: row.dispatch_generation + 1 });
  await transaction.query(
    "UPDATE workflow_steps SET dispatch_generation = $1 WHERE id = $2",
    [job.dispatchGeneration, row.id],
  );
  await queueDelivery(transaction, job, options.delayMs);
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
