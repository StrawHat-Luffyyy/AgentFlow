import { createHash, randomInt, randomUUID } from "node:crypto";
import type { Database, Transaction } from "@agentflow/db";
import { one, withTransaction } from "@agentflow/db";
import {
  canonicalJson,
  defaultRetryPolicy,
  operationJobSchema,
  setExecutionSpanAttributes,
  tracer,
  workflowDefinitionSchema,
  type OperationJob,
  type ApprovalDecision,
  type ReconciliationDecision,
  type RetryPolicy,
  type WorkflowDefinition,
  type WorkflowStepDefinition,
  type ModelPrice,
  type ModelPriceTable,
  isModelAllowed,
  usageCostUsd,
} from "@agentflow/shared";

export class NotFoundError extends Error {}
export class ConflictError extends Error {}
/** The caller asked for more than this installation allows one owner. */
export class QuotaExceededError extends Error {}

/** Operator ceilings applied when a run is created. An absent field is unlimited. */
export interface RunLimits {
  /** Runs one owner may have open at once. */
  maxOpenRuns?: number;
  /** Token budget given to runs that set none, and the most a run may ask for. */
  maxTokens?: number;
  /** `provider/model` entries, or `provider/*`. */
  allowedModels?: readonly string[];
}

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

/**
 * A pause takes effect when the running step finishes, so work a worker has already claimed keeps
 * going under PAUSE_REQUESTED. Cancellation is different: its results are always discarded.
 */
function allowsClaimedWork(control: string): boolean {
  return control === "RUN" || control === "PAUSE_REQUESTED";
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Distinct LLM providers used by AGENT steps of a workflow version (sorted; empty when none). */
function agentProvidersSql(versionAlias: string): string {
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

async function materializeStep(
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
      input.definition.kind === "TOOL" ? input.definition.effectClass : "PURE",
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
    await transaction.query(
      `INSERT INTO outbox (id, run_id, step_id, generation, kind, payload_json)
       VALUES ($1, $2, $3, 1, 'DISPATCH_OPERATION', $4::jsonb)`,
      [randomUUID(), input.runId, stepId, JSON.stringify(job)],
    );
  }
  return { stepId, approvalId: null };
}

async function nextEventSequence(transaction: Transaction, runId: string): Promise<number> {
  const result = await transaction.query<{ next_sequence: number }>(
    "SELECT COALESCE(MAX(sequence), 0)::integer + 1 AS next_sequence FROM audit_events WHERE run_id = $1",
    [runId],
  );
  return result.rows[0]?.next_sequence ?? 1;
}

export async function createWorkflow(
  database: Database,
  input: { name: string; description: string; ownerId: string },
) {
  const id = randomUUID();
  return one<{ id: string; name: string; description: string; createdAt: Date }>(
    database,
    `INSERT INTO workflows (id, name, description, owner_id)
     VALUES ($1, $2, $3, $4)
     RETURNING id, name, description, created_at AS "createdAt"`,
    [id, input.name, input.description, input.ownerId],
  );
}

export async function createWorkflowVersion(
  database: Database,
  tenant: TenantScope,
  workflowId: string,
  version: number,
  definitionInput: WorkflowDefinition,
) {
  const definition = workflowDefinitionSchema.parse(definitionInput);
  const workflow = await database.query("SELECT 1 FROM workflows WHERE id = $1 AND owner_id = $2", [workflowId, tenant.ownerId]);
  if (workflow.rowCount === 0) throw new NotFoundError("Workflow not found");

  const id = randomUUID();
  return one<{
    id: string;
    workflowId: string;
    version: number;
    definition: WorkflowDefinition;
    definitionHash: string;
    createdAt: Date;
  }>(
    database,
    `INSERT INTO workflow_versions
       (id, workflow_id, version, definition_json, definition_hash)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     RETURNING id, workflow_id AS "workflowId", version,
       definition_json AS definition, definition_hash AS "definitionHash",
       created_at AS "createdAt"`,
    [id, workflowId, version, JSON.stringify(definition), hash(definition)],
  );
}

/** Starts a run. Concurrent requests with one creation key all receive the run the first one created. */
export async function createRun(...args: Parameters<typeof createRunOnce>) {
  try {
    return await createRunOnce(...args);
  } catch (error) {
    const { code, constraint } = error as { code?: string; constraint?: string };
    if (code !== "23505" || constraint !== "workflow_runs_creation_key_key") throw error;
    // Another request committed this key between our lookup and insert; the lookup now finds it.
    return createRunOnce(...args);
  }
}

async function createRunOnce(
  database: Database,
  tenant: TenantScope,
  input: {
    workflowVersionId: string;
    input: Record<string, unknown>;
    creationKey?: string | undefined;
    deadlineMs?: number | undefined;
    retryPolicy?: RetryPolicy | undefined;
    maxTokens?: number | undefined;
    maxCostUsd?: number | undefined;
  },
  options: { modelPrices?: ModelPriceTable; limits?: RunLimits } = {},
) {
  return tracer.startActiveSpan("agentflow.run.create", async (span) => {
    try {
      setExecutionSpanAttributes(span, { workflowVersionId: input.workflowVersionId });
      return await withTransaction(database, async (transaction) => {
        const retryPolicy = input.retryPolicy ?? defaultRetryPolicy;
        const deadlineMs = input.deadlineMs ?? 300_000;
        const limits = options.limits ?? {};
        if (limits.maxTokens !== undefined && (input.maxTokens ?? 0) > limits.maxTokens) {
          throw new QuotaExceededError(`maxTokens may be at most ${limits.maxTokens} on this installation`);
        }
        if (input.creationKey !== undefined) {
          const existing = await transaction.query<{
            id: string;
            workflow_version_id: string;
            input_hash: string;
            deadline_ms: string;
            max_attempts: number;
            retry_initial_ms: number;
            retry_multiplier: number;
            retry_cap_ms: number;
            max_tokens: string | null;
            max_cost_usd: string | null;
          }>(
            `SELECT wr.id, wr.workflow_version_id, wr.input_hash,
               EXTRACT(EPOCH FROM (wr.deadline_at - wr.created_at)) * 1000 AS deadline_ms,
               ws.max_attempts, ws.retry_initial_ms, ws.retry_multiplier, ws.retry_cap_ms,
               wr.max_tokens, wr.max_cost_usd
             FROM workflow_runs wr
             JOIN workflow_steps ws ON ws.run_id = wr.id AND ws.position = 0
             JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
             JOIN workflows w ON w.id = wv.workflow_id
             WHERE wr.creation_key = $1 AND w.owner_id = $2`,
            [input.creationKey, tenant.ownerId],
          );
          const row = existing.rows[0];
          if (row) {
            if (
              row.workflow_version_id !== input.workflowVersionId ||
              row.input_hash !== hash(input.input) ||
              Number(row.deadline_ms) !== deadlineMs ||
              row.max_attempts !== retryPolicy.maxAttempts ||
              row.retry_initial_ms !== retryPolicy.initialBackoffMs ||
              row.retry_multiplier !== retryPolicy.multiplier ||
              row.retry_cap_ms !== retryPolicy.maxBackoffMs ||
              // A run created without a budget may carry the installation's default instead.
              ((row.max_tokens === null ? undefined : Number(row.max_tokens)) !== input.maxTokens &&
                !(input.maxTokens === undefined && limits.maxTokens !== undefined)) ||
              (row.max_cost_usd === null ? undefined : Number(row.max_cost_usd)) !== input.maxCostUsd
            ) {
              throw new ConflictError("Creation key is already bound to different input or policy");
            }
            setExecutionSpanAttributes(span, { runId: row.id });
            return loadRun(transaction, row.id);
          }
        }

        const version = await transaction.query<{
          definition_json: WorkflowDefinition;
        }>(
          `SELECT wv.definition_json FROM workflow_versions wv JOIN workflows w ON w.id = wv.workflow_id
           WHERE wv.id = $1 AND w.owner_id = $2`,
          [input.workflowVersionId, tenant.ownerId],
        );
        const versionRow = version.rows[0];
        if (!versionRow) throw new NotFoundError("Workflow version not found");
        const definition = workflowDefinitionSchema.parse(versionRow.definition_json);
        const firstDefinition = definition.steps[0];
        if (!firstDefinition) throw new ConflictError("Workflow version has no steps");
        for (const step of definition.steps) {
          if (step.kind !== "AGENT" || !limits.allowedModels) continue;
          if (!isModelAllowed(limits.allowedModels, step.provider, step.model)) {
            throw new ConflictError(`Model ${step.provider}/${step.model} is not enabled on this installation (AGENTFLOW_ALLOWED_MODELS)`);
          }
        }
        if (limits.maxOpenRuns !== undefined) {
          // Serializes run creation per owner, so concurrent requests cannot all see the last free place.
          await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`run-quota:${tenant.ownerId}`]);
          const open = await transaction.query<{ count: number }>(
            `SELECT count(*)::integer AS count FROM workflow_runs wr
             JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
             JOIN workflows w ON w.id = wv.workflow_id
             WHERE wr.lifecycle = 'OPEN' AND w.owner_id = $1`,
            [tenant.ownerId],
          );
          if (open.rows[0]!.count >= limits.maxOpenRuns) {
            throw new QuotaExceededError(`This account already has ${limits.maxOpenRuns} open runs, the most allowed`);
          }
        }
        // A cost budget needs a configured price for every model this version can call;
        // the relevant prices are snapshotted on the run so later edits never change it.
        let priceSnapshot: ModelPriceTable | null = null;
        if (input.maxCostUsd !== undefined) {
          priceSnapshot = {};
          for (const step of definition.steps) {
            if (step.kind !== "AGENT") continue;
            const key = `${step.provider}/${step.model}`;
            const price = options.modelPrices?.[key];
            if (!price) {
              throw new ConflictError(`maxCostUsd requires a configured price for ${key} (AGENTFLOW_MODEL_PRICES)`);
            }
            priceSnapshot[key] = price;
          }
        }

        const runId = randomUUID();
        setExecutionSpanAttributes(span, { runId });
        const checkpointId = randomUUID();
        const eventId = randomUUID();

        await transaction.query(
          `INSERT INTO workflow_runs
             (id, workflow_version_id, creation_key, input_json, input_hash, lifecycle, deadline_at,
              max_tokens, max_cost_usd, price_table_json)
           VALUES ($1, $2, $3, $4::jsonb, $5, 'OPEN', now() + ($6 * interval '1 millisecond'),
             $7, $8, $9::jsonb)`,
          [
            runId,
            input.workflowVersionId,
            input.creationKey ?? null,
            JSON.stringify(input.input),
            hash(input.input),
            deadlineMs,
            input.maxTokens ?? limits.maxTokens ?? null,
            input.maxCostUsd ?? null,
            priceSnapshot === null ? null : JSON.stringify(priceSnapshot),
          ],
        );
        const first = await materializeStep(transaction, {
          runId,
          workflowVersionId: input.workflowVersionId,
          position: 0,
          definition: firstDefinition,
          stepInput: input.input,
          policy: retryPolicy,
          control: "RUN",
        });
        await transaction.query(
          `INSERT INTO checkpoints
             (id, run_id, revision, workflow_version_id, cursor, reason, snapshot_json)
           VALUES ($1, $2, 0, $3, $4, 'RUN_CREATED', $5::jsonb)`,
          [
            checkpointId,
            runId,
            input.workflowVersionId,
            firstDefinition.key,
            JSON.stringify({ input: input.input, completedOperations: [] }),
          ],
        );
        await transaction.query(
          "UPDATE workflow_runs SET current_checkpoint_id = $1 WHERE id = $2",
          [checkpointId, runId],
        );
        await transaction.query(
          `INSERT INTO audit_events
             (id, run_id, sequence, step_id, type, payload_json)
           VALUES ($1, $2, 1, $3, 'RUN_CREATED', $4::jsonb)`,
          [
            eventId,
            runId,
            first.stepId,
            JSON.stringify({
              checkpointId,
              workflowVersionId: input.workflowVersionId,
              approvalId: first.approvalId,
            }),
          ],
        );
        return loadRun(transaction, runId);
      });
    } finally {
      span.end();
    }
  });
}

type Queryable = Pick<Database, "query"> | Pick<Transaction, "query">;

/**
 * Who a request acts for. Every exported function that takes a resource id from a caller also
 * takes this and applies it in SQL, so a route cannot reach another tenant's data by omission.
 */
export interface TenantScope {
  ownerId: string;
}

/** 404s unless the run belongs to the tenant. Workflow owners are immutable, so the answer cannot go stale. */
async function assertRunOwned(database: Queryable, tenant: TenantScope, runId: string): Promise<void> {
  const owned = await database.query(
    `SELECT 1 FROM workflow_runs wr
     JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     WHERE wr.id = $1 AND w.owner_id = $2`,
    [runId, tenant.ownerId],
  );
  if (owned.rowCount === 0) throw new NotFoundError("Run not found");
}

export interface ListRunsOptions {
  limit?: number;
  offset?: number;
  ownerId: string;
  /** Public statuses to include (as returned in `publicStatus`); empty or absent means all. */
  statuses?: readonly string[];
  workflowId?: string;
  /** Inclusive lower and exclusive upper bound on creation time. */
  createdFrom?: Date;
  createdTo?: Date;
}

/** SQL mirror of derivePublicStatus, so the runs list can be filtered by public status in the database. */
const publicStatusSql = `CASE
  WHEN wr.lifecycle <> 'OPEN' THEN wr.lifecycle
  WHEN wr.control IN ('PAUSED', 'PAUSE_REQUESTED') THEN wr.control
  WHEN wr.control = 'CANCEL_REQUESTED' THEN 'CANCEL_REQUESTED'
  WHEN wr.wait_reason = 'RECONCILIATION' THEN 'NEEDS_ATTENTION'
  WHEN wr.wait_reason = 'APPROVAL' THEN 'WAITING_APPROVAL'
  WHEN wr.wait_reason = 'RETRY' THEN 'RETRY_WAIT'
  WHEN COALESCE(step_stats.has_running, false) THEN 'RUNNING'
  ELSE 'QUEUED' END`;

export async function listRuns(database: Queryable, options: ListRunsOptions) {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const statuses = options.statuses && options.statuses.length > 0 ? [...options.statuses] : null;
  // One filtered relation feeds both the page and the total, so they always agree.
  const filtered = `
    WITH listed AS (
      SELECT wr.id, wr.workflow_version_id AS "workflowVersionId",
         w.id AS "workflowId", w.name AS "workflowName", wv.version AS "workflowVersion",
         wr.lifecycle, wr.control, wr.wait_reason AS "waitReason",
         wr.created_at AS "createdAt", wr.finished_at AS "finishedAt",
         wr.deadline_at AS "deadlineAt", wr.failure_json AS failure,
         wr.max_tokens::float8 AS "maxTokens", wr.max_cost_usd::float8 AS "maxCostUsd",
         COALESCE(step_stats.step_count, 0)::integer AS "stepCount",
         COALESCE(step_stats.completed_step_count, 0)::integer AS "completedStepCount",
         COALESCE(step_stats.attempt_count, 0)::integer AS "attemptCount",
         COALESCE(step_stats.has_running, false) AS "hasRunning",
         COALESCE(usage_stats.input_tokens, 0)::integer AS "inputTokens",
         COALESCE(usage_stats.output_tokens, 0)::integer AS "outputTokens",
         COALESCE(saved_stats.replay_tokens, 0)::integer AS "savedByReplayTokens",
         COALESCE(saved_stats.cache_tokens, 0)::integer AS "savedByCacheTokens",
         ${agentProvidersSql("wv")} AS providers,
         ${publicStatusSql} AS public_status
       FROM workflow_runs wr
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       JOIN workflows w ON w.id = wv.workflow_id
       LEFT JOIN LATERAL (
         SELECT count(*) AS step_count,
           count(*) FILTER (WHERE status = 'SUCCEEDED') AS completed_step_count,
           COALESCE(sum(attempt_count), 0) AS attempt_count,
           bool_or(status = 'RUNNING') AS has_running
         FROM workflow_steps WHERE run_id = wr.id
       ) step_stats ON true
       LEFT JOIN LATERAL (
         SELECT COALESCE(sum(input_tokens), 0) AS input_tokens,
           COALESCE(sum(output_tokens), 0) AS output_tokens
         FROM usage_records WHERE run_id = wr.id
       ) usage_stats ON true
       -- Tokens not re-billed, split like totalsOf: journal replays vs response-cache hits.
       LEFT JOIN LATERAL (
         SELECT COALESCE(sum(COALESCE(saved_input_tokens, 0) + COALESCE(saved_output_tokens, 0))
             FILTER (WHERE source = 'JOURNAL'), 0) AS replay_tokens,
           COALESCE(sum(COALESCE(saved_input_tokens, 0) + COALESCE(saved_output_tokens, 0))
             FILTER (WHERE source <> 'JOURNAL'), 0) AS cache_tokens
         FROM harness_replays WHERE run_id = wr.id
       ) saved_stats ON true
       WHERE w.owner_id = $1
         AND ($2::uuid IS NULL OR w.id = $2)
         AND ($3::timestamptz IS NULL OR wr.created_at >= $3)
         AND ($4::timestamptz IS NULL OR wr.created_at < $4)
    )`;
  const filters = [
    options.ownerId,
    options.workflowId ?? null,
    options.createdFrom?.toISOString() ?? null,
    options.createdTo?.toISOString() ?? null,
    statuses,
  ];
  const [runs, count] = await Promise.all([
    database.query(
      `${filtered}
       SELECT * FROM listed WHERE ($5::text[] IS NULL OR public_status = ANY($5))
       ORDER BY "createdAt" DESC, id DESC LIMIT $6 OFFSET $7`,
      [...filters, limit, offset],
    ),
    database.query<{ total: number }>(
      `${filtered}
       SELECT count(*)::integer AS total FROM listed WHERE ($5::text[] IS NULL OR public_status = ANY($5))`,
      filters,
    ),
  ]);

  const items = (runs.rows as Array<Record<string, unknown> & {
    lifecycle: string;
    control: string;
    waitReason: string;
    hasRunning: boolean;
    public_status: string;
  }>).map(({ hasRunning, public_status: _publicStatus, ...run }) => ({
    ...run,
    publicStatus: derivePublicStatus(run, hasRunning ? [{ status: "RUNNING" }] : []),
  }));
  return { runs: items, total: count.rows[0]?.total ?? 0, limit, offset };
}

function derivePublicStatus(
  run: { lifecycle: string; control: string; waitReason: string },
  steps: Array<{ status: string }>,
): string {
  return run.lifecycle !== "OPEN"
    ? run.lifecycle
    : run.control === "PAUSED" || run.control === "PAUSE_REQUESTED"
      ? run.control
      : run.control === "CANCEL_REQUESTED"
        ? "CANCEL_REQUESTED"
        : run.waitReason === "RECONCILIATION"
          ? "NEEDS_ATTENTION"
          : run.waitReason === "APPROVAL"
            ? "WAITING_APPROVAL"
            : run.waitReason === "RETRY"
              ? "RETRY_WAIT"
              : steps.some((step) => step.status === "RUNNING")
                ? "RUNNING"
                : "QUEUED";
}

export async function getRun(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  return loadRun(database, runId);
}

/** Unscoped: only for callers in this module that have already established ownership. */
async function loadRun(database: Queryable, runId: string) {
  const runResult = await database.query<{
    id: string;
    workflowVersionId: string;
    lifecycle: string;
    control: string;
    waitReason: string;
    input: Record<string, unknown>;
    stateRevision: number;
    currentCheckpointId: string;
    createdAt: Date;
    finishedAt: Date | null;
    deadlineAt: Date;
    failure: Record<string, unknown> | null;
  }>(
    `SELECT id, workflow_version_id AS "workflowVersionId", lifecycle, control,
       wait_reason AS "waitReason",
       input_json AS input, state_revision AS "stateRevision",
       current_checkpoint_id AS "currentCheckpointId", created_at AS "createdAt",
       finished_at AS "finishedAt", deadline_at AS "deadlineAt", failure_json AS failure,
       max_tokens::float8 AS "maxTokens", max_cost_usd::float8 AS "maxCostUsd",
       (SELECT ${agentProvidersSql("wv")} FROM workflow_versions wv WHERE wv.id = workflow_runs.workflow_version_id) AS providers,
       (SELECT w.id FROM workflow_versions wv JOIN workflows w ON w.id = wv.workflow_id
        WHERE wv.id = workflow_runs.workflow_version_id) AS "workflowId",
       (SELECT w.name FROM workflow_versions wv JOIN workflows w ON w.id = wv.workflow_id
        WHERE wv.id = workflow_runs.workflow_version_id) AS "workflowName",
       (SELECT wv.version FROM workflow_versions wv WHERE wv.id = workflow_runs.workflow_version_id) AS "workflowVersion"
     FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  const run = runResult.rows[0];
  if (!run) throw new NotFoundError("Run not found");

  const [steps, checkpoint] = await Promise.all([
    database.query(
      `SELECT id, node_key AS "nodeKey", position, kind, handler, status,
         effect_class AS "effectClass", tool_version AS "toolVersion",
         input_json AS input, accepted_output_json AS "acceptedOutput",
         attempt_count AS "attemptCount", lease_epoch AS "leaseEpoch",
         lease_owner AS "leaseOwner", lease_expires_at AS "leaseExpiresAt",
         next_attempt_at AS "nextAttemptAt", max_attempts AS "maxAttempts",
         failure_json AS failure,
         dispatch_generation AS "dispatchGeneration", created_at AS "createdAt",
         completed_at AS "completedAt"
       FROM workflow_steps WHERE run_id = $1 ORDER BY position`,
      [runId],
    ),
    database.query(
      `SELECT id, revision, parent_id AS "parentId", cursor, reason,
         snapshot_json AS snapshot, created_at AS "createdAt"
       FROM checkpoints WHERE id = $1`,
      [run.currentCheckpointId],
    ),
  ]);

  const stepRows = steps.rows as Array<{ status: string }>;
  const publicStatus = derivePublicStatus(run, stepRows);
  return { ...run, publicStatus, steps: steps.rows, checkpoint: checkpoint.rows[0] };
}

export async function getRunAttempts(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const attempts = await database.query(
    `SELECT sa.id, sa.step_id AS "stepId", ws.node_key AS "stepKey",
       ws.position AS "stepPosition", sa.attempt_no AS "attemptNo", sa.epoch,
       sa.worker_id AS "workerId", sa.status, sa.started_at AS "startedAt",
       sa.deadline_at AS "deadlineAt", sa.finished_at AS "finishedAt",
       sa.error_class AS "errorClass", sa.retryable, sa.error_json AS error
     FROM step_attempts sa
     JOIN workflow_steps ws ON ws.id = sa.step_id
     WHERE ws.run_id = $1
     ORDER BY ws.position, sa.attempt_no`,
    [runId],
  );
  return attempts.rows;
}

export async function getRunHistory(database: Database, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const events = await database.query(
    `SELECT id, sequence, step_id AS "stepId", attempt_id AS "attemptId",
       type, payload_json AS payload, created_at AS "createdAt"
     FROM audit_events WHERE run_id = $1 ORDER BY sequence`,
    [runId],
  );
  return events.rows;
}

export async function getRunApprovals(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const approvals = await database.query(
    `SELECT id, run_id AS "runId", step_id AS "stepId", generation, status,
       proposal_json AS proposal, proposal_hash AS "proposalHash",
       payload_json AS payload, payload_hash AS "payloadHash",
       reviewer_role AS "reviewerRole", expires_at AS "expiresAt",
       decision, decision_at AS "decisionAt", decided_by AS "decidedBy",
       decided_role AS "decidedRole", decision_request_id AS "decisionRequestId",
       created_at AS "createdAt"
     FROM approvals WHERE run_id = $1 ORDER BY created_at, id`,
    [runId],
  );
  return approvals.rows;
}

export interface AdvertisedProvider {
  name: string;
  models: string[];
}

/** Advisory readiness only: never consulted when creating, claiming, or executing work. */
export async function recordWorkerHeartbeat(
  database: Queryable,
  input: { workerId: string; providers: AdvertisedProvider[] },
): Promise<void> {
  await database.query(
    `INSERT INTO worker_heartbeats (worker_id, providers) VALUES ($1, $2::jsonb)
     ON CONFLICT (worker_id) DO UPDATE SET providers = EXCLUDED.providers, last_seen_at = now()`,
    [input.workerId, JSON.stringify(input.providers)],
  );
}

export async function listAvailableProviders(database: Queryable, options: { freshWithinMs?: number } = {}) {
  const freshWithinMs = options.freshWithinMs ?? 30_000;
  const workers = await database.query<{ providers: AdvertisedProvider[]; last_seen_at: Date }>(
    `SELECT providers, last_seen_at FROM worker_heartbeats
     WHERE last_seen_at > now() - ($1 * interval '1 millisecond')`,
    [freshWithinMs],
  );
  const byName = new Map<string, { models: Set<string>; workerCount: number; lastSeenAt: Date }>();
  for (const worker of workers.rows) {
    for (const provider of worker.providers) {
      const entry = byName.get(provider.name) ?? { models: new Set<string>(), workerCount: 0, lastSeenAt: worker.last_seen_at };
      for (const model of provider.models) entry.models.add(model);
      entry.workerCount += 1;
      if (worker.last_seen_at > entry.lastSeenAt) entry.lastSeenAt = worker.last_seen_at;
      byName.set(provider.name, entry);
    }
  }
  return {
    workers: workers.rowCount ?? 0,
    providers: [...byName.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({
        name,
        models: [...entry.models].sort(),
        workerCount: entry.workerCount,
        lastSeenAt: entry.lastSeenAt.toISOString(),
      })),
  };
}

export async function listPendingApprovals(
  database: Queryable,
  options: { ownerId: string; roles: readonly string[]; runId?: string },
) {
  const approvals = await database.query(
    `SELECT a.id, a.run_id AS "runId", a.step_id AS "stepId", a.generation, a.status,
       a.proposal_json AS proposal, a.proposal_hash AS "proposalHash",
       a.payload_json AS payload, a.payload_hash AS "payloadHash",
       a.reviewer_role AS "reviewerRole", a.expires_at AS "expiresAt",
       a.decision, a.decision_at AS "decisionAt", a.decided_by AS "decidedBy",
       a.decided_role AS "decidedRole", a.decision_request_id AS "decisionRequestId",
       a.created_at AS "createdAt"
     FROM approvals a
     JOIN workflow_runs wr ON wr.id = a.run_id
     JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     WHERE a.status = 'PENDING' AND a.expires_at > now()
       AND a.reviewer_role = ANY($2::text[]) AND w.owner_id = $1
       AND ($3::uuid IS NULL OR a.run_id = $3)
     ORDER BY a.created_at, a.id`,
    [options.ownerId, [...options.roles], options.runId ?? null],
  );
  return approvals.rows;
}

export async function listWorkflows(database: Queryable, options: { ownerId: string }) {
  const workflows = await database.query(
    `SELECT w.id, w.name, w.description, w.created_at AS "createdAt",
       max(wv.version) AS "latestVersion", count(wv.id)::integer AS "versionCount"
     FROM workflows w LEFT JOIN workflow_versions wv ON wv.workflow_id = w.id
     WHERE w.owner_id = $1
     GROUP BY w.id
     ORDER BY w.created_at DESC, w.id DESC`,
    [options.ownerId],
  );
  return { workflows: workflows.rows };
}

export async function getWorkflow(database: Queryable, tenant: TenantScope, workflowId: string) {
  const workflow = await database.query(
    `SELECT id, name, description, created_at AS "createdAt" FROM workflows WHERE id = $1 AND owner_id = $2`,
    [workflowId, tenant.ownerId],
  );
  if (workflow.rowCount === 0) throw new NotFoundError("Workflow not found");
  const versions = await database.query(
    `SELECT id, version, created_at AS "createdAt",
       jsonb_array_length(definition_json->'steps')::integer AS "stepCount",
       ${agentProvidersSql("wv")} AS providers,
       definition_json->'steps' AS steps
     FROM workflow_versions wv WHERE workflow_id = $1 ORDER BY version`,
    [workflowId],
  );
  return { ...workflow.rows[0], versions: versions.rows };
}

export async function getRunToolExecutions(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const executions = await database.query(
    `SELECT te.id, te.run_id AS "runId", te.step_id AS "stepId",
       te.attempt_id AS "attemptId", te.effect_ordinal AS "effectOrdinal",
       te.tool_name AS "toolName", te.tool_version AS "toolVersion",
       te.effect_class AS "effectClass", te.request_hash AS "requestHash",
       te.idempotency_record_id AS "idempotencyRecordId",
       ir.idempotency_key AS "idempotencyKey", ir.status AS "idempotencyStatus",
       te.invocation_status AS "invocationStatus", te.receiver_id AS "receiverId",
       te.receipt_json AS receipt, te.sent_at AS "sentAt",
       te.completed_at AS "completedAt", te.created_at AS "createdAt"
     FROM tool_executions te
     JOIN idempotency_records ir ON ir.id = te.idempotency_record_id
     WHERE te.run_id = $1 ORDER BY te.created_at, te.id`,
    [runId],
  );
  return executions.rows;
}

export async function getRunSources(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const sources = await database.query(
    `SELECT rse.step_id AS "stepId", rse.ordinal,
       rs.id, rs.corpus_version AS "corpusVersion", rs.vendor, rs.category,
       rs.title, rs.publisher, rs.source_url AS "sourceUrl",
       rs.retrieved_at AS "retrievedAt", rs.excerpt,
       rs.content_hash AS "contentHash", rse.evidence_hash AS "evidenceHash",
       rs.metadata_json AS metadata, rse.created_at AS "committedAt"
     FROM run_source_evidence rse
     JOIN research_sources rs ON rs.id = rse.source_id
     WHERE rse.run_id = $1 ORDER BY rse.ordinal`,
    [runId],
  );
  return sources.rows;
}

export async function reconcileToolExecution(
  database: Database,
  tenant: TenantScope,
  toolExecutionId: string,
  decision: ReconciliationDecision,
  reconciledBy: string,
) {
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<{
      run_id: string;
      lifecycle: string;
      control: string;
      wait_reason: string;
      state_revision: number;
      current_checkpoint_id: string;
      workflow_version_id: string;
      definition_json: WorkflowDefinition;
      step_id: string;
      position: number;
      step_status: string;
      idempotency_record_id: string;
      invocation_status: string;
      max_attempts: number;
      retry_initial_ms: number;
      retry_multiplier: number;
      retry_cap_ms: number;
    }>(
      `SELECT wr.id AS run_id, wr.lifecycle, wr.control, wr.wait_reason,
         wr.state_revision, wr.current_checkpoint_id, wr.workflow_version_id,
         wv.definition_json, ws.id AS step_id, ws.position, ws.status AS step_status,
         ws.max_attempts, ws.retry_initial_ms, ws.retry_multiplier, ws.retry_cap_ms,
         te.idempotency_record_id, te.invocation_status
       FROM tool_executions te
       JOIN workflow_steps ws ON ws.id = te.step_id
       JOIN workflow_runs wr ON wr.id = ws.run_id
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       JOIN workflows w ON w.id = wv.workflow_id
       WHERE te.id = $1 AND w.owner_id = $2 FOR UPDATE OF wr`,
      [toolExecutionId, tenant.ownerId],
    );
    const row = locked.rows[0];
    if (!row) throw new NotFoundError("Tool execution not found");
    if (
      row.lifecycle !== "OPEN" || row.wait_reason !== "RECONCILIATION" ||
      row.step_status !== "UNKNOWN" || row.invocation_status !== "UNKNOWN"
    ) {
      throw new ConflictError("Tool execution is not awaiting reconciliation");
    }
    await transaction.query("SELECT 1 FROM workflow_steps WHERE id = $1 FOR UPDATE", [row.step_id]);
    await transaction.query("SELECT 1 FROM idempotency_records WHERE id = $1 FOR UPDATE", [row.idempotency_record_id]);
    await transaction.query("SELECT 1 FROM tool_executions WHERE id = $1 FOR UPDATE", [toolExecutionId]);

    if (decision.resolution === "FAIL_FINAL") {
      const failure = { code: "EFFECT_RECONCILED_FAILED", toolExecutionId };
      await transaction.query(
        `UPDATE tool_executions SET invocation_status = 'FAILED', completed_at = now()
         WHERE id = $1`,
        [toolExecutionId],
      );
      await transaction.query(
        `UPDATE idempotency_records SET status = 'FAILED_FINAL', updated_at = now()
         WHERE id = $1`,
        [row.idempotency_record_id],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2`,
        [JSON.stringify(failure), row.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), row.run_id],
      );
      const sequence = await nextEventSequence(transaction, row.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'EFFECT_RECONCILED_FAILED', $5::jsonb)`,
        [randomUUID(), row.run_id, sequence, row.step_id, JSON.stringify({ ...failure, reconciledBy })],
      );
      return loadRun(transaction, row.run_id);
    }

    const output = {
      published: true,
      receiverId: decision.receiverId!,
      receipt: decision.receipt!,
      reconciled: true,
    };
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'SUCCEEDED', receiver_id = $1,
         receipt_json = $2::jsonb, completed_at = now() WHERE id = $3`,
      [decision.receiverId, JSON.stringify(decision.receipt), toolExecutionId],
    );
    await transaction.query(
      `UPDATE idempotency_records SET status = 'SUCCEEDED', result_json = $1::jsonb,
         receipt_json = $2::jsonb, updated_at = now() WHERE id = $3`,
      [JSON.stringify(output), JSON.stringify(decision.receipt), row.idempotency_record_id],
    );
    await transaction.query(
      `UPDATE workflow_steps SET status = 'SUCCEEDED', accepted_output_json = $1::jsonb,
         completed_at = now(), failure_json = NULL WHERE id = $2`,
      [JSON.stringify(output), row.step_id],
    );

    const definition = workflowDefinitionSchema.parse(row.definition_json);
    const nextDefinition = definition.steps[row.position + 1];
    let successorId: string | null = null;
    let successorApprovalId: string | null = null;
    if (nextDefinition) {
      const successor = await materializeStep(transaction, {
        runId: row.run_id,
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
        control: row.control,
      });
      successorId = successor.stepId;
      successorApprovalId = successor.approvalId;
    }
    const checkpointId = randomUUID();
    const revision = row.state_revision + 1;
    await transaction.query(
      `INSERT INTO checkpoints
         (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'EFFECT_RECONCILED_SUCCEEDED', $7::jsonb)`,
      [
        checkpointId,
        row.run_id,
        revision,
        row.current_checkpoint_id,
        row.workflow_version_id,
        nextDefinition?.key ?? null,
        JSON.stringify({ toolExecutionId, receiverId: decision.receiverId, successorId }),
      ],
    );
    if (nextDefinition) {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           wait_reason = $3 WHERE id = $4`,
        [checkpointId, revision, successorApprovalId ? "APPROVAL" : "NONE", row.run_id],
      );
    } else {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           lifecycle = 'SUCCEEDED', wait_reason = 'NONE', finished_at = now()
         WHERE id = $3`,
        [checkpointId, revision, row.run_id],
      );
    }
    const sequence = await nextEventSequence(transaction, row.run_id);
    await transaction.query(
      `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
       VALUES ($1, $2, $3, $4, 'EFFECT_RECONCILED_SUCCEEDED', $5::jsonb)`,
      [
        randomUUID(),
        row.run_id,
        sequence,
        row.step_id,
        JSON.stringify({ toolExecutionId, receiverId: decision.receiverId, checkpointId, successorId, reconciledBy }),
      ],
    );
    return loadRun(transaction, row.run_id);
  });
}

/** The role an approval needs; 404s for another tenant's approval. */
export async function getApprovalReviewerRole(database: Queryable, tenant: TenantScope, approvalId: string): Promise<string> {
  const approval = await database.query<{ reviewer_role: string }>(
    `SELECT a.reviewer_role FROM approvals a
     JOIN workflow_runs wr ON wr.id = a.run_id
     JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     WHERE a.id = $1 AND w.owner_id = $2`,
    [approvalId, tenant.ownerId],
  );
  const row = approval.rows[0];
  if (!row) throw new NotFoundError("Approval not found");
  return row.reviewer_role;
}

export async function decideApproval(
  database: Database,
  tenant: TenantScope,
  approvalId: string,
  decision: ApprovalDecision,
  reviewer: { id: string; role: string },
) {
  const outcome = await withTransaction(database, async (transaction) => {
    const target = await transaction.query<{
      run_id: string;
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      state_revision: number;
      current_checkpoint_id: string;
      workflow_version_id: string;
      definition_json: WorkflowDefinition;
      step_id: string;
      position: number;
      max_attempts: number;
      retry_initial_ms: number;
      retry_multiplier: number;
      retry_cap_ms: number;
    }>(
      `SELECT wr.id AS run_id, wr.lifecycle, wr.control,
         (wr.deadline_at > now()) AS deadline_valid, wr.state_revision,
         wr.current_checkpoint_id, wr.workflow_version_id, wv.definition_json,
         a.step_id, ws.position, ws.max_attempts, ws.retry_initial_ms,
         ws.retry_multiplier, ws.retry_cap_ms
       FROM approvals a
       JOIN workflow_runs wr ON wr.id = a.run_id
       JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
       JOIN workflow_steps ws ON ws.id = a.step_id
       JOIN workflows w ON w.id = wv.workflow_id
       WHERE a.id = $1 AND w.owner_id = $2
       FOR UPDATE OF wr`,
      [approvalId, tenant.ownerId],
    );
    const run = target.rows[0];
    if (!run) throw new NotFoundError("Approval not found");

    const replay = await transaction.query<{
      id: string;
      decision: string | null;
      proposal_hash: string;
      payload_hash: string;
      decided_by: string | null;
      decided_role: string | null;
    }>(
      `SELECT id, decision, proposal_hash, payload_hash, decided_by, decided_role
       FROM approvals WHERE decision_request_id = $1 FOR UPDATE`,
      [decision.decisionRequestId],
    );
    const replayRow = replay.rows[0];
    if (replayRow) {
      if (
        replayRow.id !== approvalId ||
        replayRow.decision !== decision.decision ||
        replayRow.proposal_hash !== decision.proposalHash ||
        replayRow.payload_hash !== decision.payloadHash ||
        replayRow.decided_by !== reviewer.id ||
        replayRow.decided_role !== reviewer.role
      ) {
        throw new ConflictError("Decision request ID is already bound to a different decision");
      }
      return { kind: "accepted" as const, runId: run.run_id, replayed: true };
    }

    const approvalResult = await transaction.query<{
      status: string;
      proposal_hash: string;
      payload_hash: string;
      payload_json: Record<string, unknown>;
      reviewer_role: string;
      unexpired: boolean;
    }>(
      `SELECT status, proposal_hash, payload_hash, payload_json, reviewer_role,
         (expires_at > now()) AS unexpired
       FROM approvals WHERE id = $1 FOR UPDATE`,
      [approvalId],
    );
    const approval = approvalResult.rows[0]!;
    if (run.lifecycle !== "OPEN") throw new ConflictError("Terminal run cannot accept approval decisions");
    if (approval.status !== "PENDING") throw new ConflictError("Approval has already been resolved");
    if (approval.reviewer_role !== reviewer.role) {
      throw new ConflictError("Reviewer role is not authorized for this approval");
    }
    if (
      approval.proposal_hash !== decision.proposalHash ||
      approval.payload_hash !== decision.payloadHash
    ) {
      throw new ConflictError("Approval hashes do not match the persisted proposal and payload");
    }
    if (!run.deadline_valid) {
      const failure = { code: "RUN_DEADLINE_EXCEEDED" };
      await transaction.query(
        "UPDATE approvals SET status = 'CANCELLED', decision_at = now() WHERE id = $1",
        [approvalId],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2 AND status = 'WAITING_APPROVAL'`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'TIMED_OUT', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'RUN_TIMED_OUT', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "timedOut" as const };
    }
    if (!approval.unexpired) {
      const failure = { code: "APPROVAL_EXPIRED", approvalId };
      await transaction.query(
        "UPDATE approvals SET status = 'EXPIRED', decision_at = now() WHERE id = $1",
        [approvalId],
      );
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2 AND status = 'WAITING_APPROVAL'`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'APPROVAL_EXPIRED', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "expired" as const };
    }

    const approvalStatus = decision.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    await transaction.query(
      `UPDATE approvals SET status = $1, decision = $2, decision_at = now(),
         decided_by = $3, decided_role = $4, decision_request_id = $5
       WHERE id = $6`,
      [approvalStatus, decision.decision, reviewer.id, reviewer.role, decision.decisionRequestId, approvalId],
    );

    if (decision.decision === "REJECT") {
      const failure = { code: "APPROVAL_REJECTED", approvalId, reviewerId: reviewer.id };
      await transaction.query(
        `UPDATE workflow_steps SET status = 'FAILED', completed_at = now(),
           failure_json = $1::jsonb WHERE id = $2`,
        [JSON.stringify(failure), run.step_id],
      );
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'FAILED', wait_reason = 'NONE',
           failure_json = $1::jsonb, finished_at = now() WHERE id = $2`,
        [JSON.stringify(failure), run.run_id],
      );
      const sequence = await nextEventSequence(transaction, run.run_id);
      await transaction.query(
        `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
         VALUES ($1, $2, $3, $4, 'APPROVAL_REJECTED', $5::jsonb)`,
        [randomUUID(), run.run_id, sequence, run.step_id, JSON.stringify(failure)],
      );
      return { kind: "accepted" as const, runId: run.run_id, replayed: false };
    }

    await transaction.query(
      `UPDATE workflow_steps SET status = 'SUCCEEDED', accepted_output_json = $1::jsonb,
         completed_at = now(), failure_json = NULL WHERE id = $2`,
      [JSON.stringify(approval.payload_json), run.step_id],
    );
    const definition = workflowDefinitionSchema.parse(run.definition_json);
    const nextDefinition = definition.steps[run.position + 1];
    let successorId: string | null = null;
    let successorApprovalId: string | null = null;
    if (nextDefinition) {
      const successor = await materializeStep(transaction, {
        runId: run.run_id,
        workflowVersionId: run.workflow_version_id,
        position: run.position + 1,
        definition: nextDefinition,
        stepInput: approval.payload_json,
        policy: {
          maxAttempts: run.max_attempts,
          initialBackoffMs: run.retry_initial_ms,
          multiplier: run.retry_multiplier,
          maxBackoffMs: run.retry_cap_ms,
        },
        control: run.control,
      });
      successorId = successor.stepId;
      successorApprovalId = successor.approvalId;
    }

    const checkpointId = randomUUID();
    const revision = run.state_revision + 1;
    await transaction.query(
      `INSERT INTO checkpoints
         (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       VALUES ($1, $2, $3, $4, $5, $6, 'APPROVAL_APPROVED', $7::jsonb)`,
      [
        checkpointId,
        run.run_id,
        revision,
        run.current_checkpoint_id,
        run.workflow_version_id,
        nextDefinition?.key ?? null,
        JSON.stringify({ approvalId, reviewerId: reviewer.id, successorId, successorApprovalId }),
      ],
    );
    if (nextDefinition) {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           wait_reason = $3 WHERE id = $4`,
        [checkpointId, revision, successorApprovalId ? "APPROVAL" : "NONE", run.run_id],
      );
    } else {
      await transaction.query(
        `UPDATE workflow_runs SET current_checkpoint_id = $1, state_revision = $2,
           lifecycle = 'SUCCEEDED', wait_reason = 'NONE', finished_at = now()
         WHERE id = $3`,
        [checkpointId, revision, run.run_id],
      );
    }
    const sequence = await nextEventSequence(transaction, run.run_id);
    await transaction.query(
      `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
       VALUES ($1, $2, $3, $4, 'APPROVAL_APPROVED', $5::jsonb)`,
      [
        randomUUID(),
        run.run_id,
        sequence,
        run.step_id,
        JSON.stringify({ approvalId, reviewerId: reviewer.id, checkpointId, successorId }),
      ],
    );
    return { kind: "accepted" as const, runId: run.run_id, replayed: false };
  });

  if (outcome.kind === "expired") throw new ConflictError("Approval has expired");
  if (outcome.kind === "timedOut") throw new ConflictError("Run deadline has expired");
  return {
    replayed: outcome.replayed,
    run: await loadRun(database, outcome.runId),
    approvals: await getRunApprovals(database, tenant, outcome.runId),
  };
}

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

export interface PreparedToolExecution {
  toolExecutionId: string;
  idempotencyRecordId: string;
  key: string;
  requestHash: string;
  effectClass: string;
  receiverNamespace: string;
}

const controlledPublicationNamespace = "controlled-publication-v1";

export async function prepareToolExecution(
  database: Database,
  operation: ClaimedOperation,
): Promise<PreparedToolExecution> {
  if (operation.kind !== "TOOL") throw new ConflictError("Operation is not a tool step");
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const row = locked.rows[0];
    if (
      !row || row.lifecycle !== "OPEN" || !allowsClaimedWork(row.control) || !row.deadline_valid ||
      row.status !== "RUNNING" || row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch || !row.lease_valid ||
      row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Tool invocation rejected by lease fencing");
    }

    const requestHash = hash(operation.input);
    const key = `agentflow:${operation.runId}:${operation.operationId}:0`;
    const scope = `run:${operation.runId}`;
    const recordId = randomUUID();
    await transaction.query(
      `INSERT INTO idempotency_records
         (id, run_id, operation_id, effect_ordinal, scope, tool_namespace,
          idempotency_key, request_hash, status, receiver_account, retention_until)
       VALUES ($1, $2, $3, 0, $4, $5, $6, $7, 'PREPARED', 'controlled',
         now() + interval '30 days')
       ON CONFLICT (operation_id, effect_ordinal) DO NOTHING`,
      [recordId, operation.runId, operation.operationId, scope, controlledPublicationNamespace, key, requestHash],
    );
    const recordResult = await transaction.query<{
      id: string;
      request_hash: string;
      idempotency_key: string;
      tool_namespace: string;
      status: string;
    }>(
      `SELECT id, request_hash, idempotency_key, tool_namespace, status
       FROM idempotency_records WHERE operation_id = $1 AND effect_ordinal = 0
       FOR UPDATE`,
      [operation.operationId],
    );
    const record = recordResult.rows[0]!;
    if (
      record.request_hash !== requestHash || record.idempotency_key !== key ||
      record.tool_namespace !== controlledPublicationNamespace
    ) {
      throw new ConflictError("Stable tool identity is bound to different request data");
    }
    if (record.status === "SUCCEEDED" || record.status === "FAILED_FINAL" || record.status === "UNKNOWN") {
      throw new ConflictError(`Tool identity is already ${record.status}`);
    }
    if (operation.effectClass === "UNSAFE_WRITE" && record.status === "IN_FLIGHT") {
      const prior = await transaction.query(
        "SELECT 1 FROM tool_executions WHERE idempotency_record_id = $1 AND attempt_id <> $2 LIMIT 1",
        [record.id, operation.attemptId],
      );
      if (prior.rowCount !== 0) {
        throw new ConflictError("Unsafe tool outcome must be reconciled before another send");
      }
    }

    const toolExecutionId = randomUUID();
    await transaction.query(
      `INSERT INTO tool_executions
         (id, run_id, step_id, attempt_id, effect_ordinal, tool_name, tool_version,
          effect_class, request_hash, idempotency_record_id, invocation_status)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, 'PREPARED')
       ON CONFLICT (attempt_id, effect_ordinal) DO NOTHING`,
      [
        toolExecutionId,
        operation.runId,
        operation.operationId,
        operation.attemptId,
        operation.handler,
        operation.toolVersion,
        operation.effectClass,
        requestHash,
        record.id,
      ],
    );
    const execution = await transaction.query<{ id: string; request_hash: string; invocation_status: string }>(
      `SELECT id, request_hash, invocation_status FROM tool_executions
       WHERE attempt_id = $1 AND effect_ordinal = 0 FOR UPDATE`,
      [operation.attemptId],
    );
    const executionRow = execution.rows[0]!;
    if (executionRow.request_hash !== requestHash || executionRow.invocation_status !== "PREPARED") {
      throw new ConflictError("Tool attempt has already left its prepared state");
    }
    await transaction.query(
      `UPDATE idempotency_records SET status = 'IN_FLIGHT',
         first_sent_at = COALESCE(first_sent_at, now()), updated_at = now()
       WHERE id = $1`,
      [record.id],
    );
    await transaction.query(
      `UPDATE tool_executions SET invocation_status = 'IN_FLIGHT', sent_at = now()
       WHERE id = $1`,
      [executionRow.id],
    );
    return {
      toolExecutionId: executionRow.id,
      idempotencyRecordId: record.id,
      key,
      requestHash,
      effectClass: operation.effectClass,
      receiverNamespace: controlledPublicationNamespace,
    };
  });
}

export async function publishToControlledReceiver(
  database: Database,
  intent: PreparedToolExecution,
  payload: Record<string, unknown>,
) {
  if (hash(payload) !== intent.requestHash) {
    throw new ConflictError("Receiver payload does not match the prepared tool request");
  }
  return withTransaction(database, async (transaction) => {
    const receiverId = randomUUID();
    const receipt = { receiverId, status: "ACCEPTED" };
    const idempotencyKey = intent.effectClass === "RECEIVER_IDEMPOTENT_WRITE" ? intent.key : null;
    if (idempotencyKey) {
      await transaction.query(
        `INSERT INTO controlled_publication_effects
           (id, receiver_namespace, idempotency_key, request_hash, payload_json, receipt_json)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         ON CONFLICT (receiver_namespace, idempotency_key)
           WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [
          receiverId,
          intent.receiverNamespace,
          idempotencyKey,
          intent.requestHash,
          JSON.stringify(payload),
          JSON.stringify(receipt),
        ],
      );
      const persisted = await transaction.query<{
        id: string;
        request_hash: string;
        receipt_json: Record<string, unknown>;
      }>(
        `SELECT id, request_hash, receipt_json FROM controlled_publication_effects
         WHERE receiver_namespace = $1 AND idempotency_key = $2 FOR UPDATE`,
        [intent.receiverNamespace, idempotencyKey],
      );
      const row = persisted.rows[0]!;
      if (row.request_hash !== intent.requestHash) {
        throw new ConflictError("Receiver idempotency key is bound to a different request");
      }
      return { receiverId: row.id, receipt: row.receipt_json, replayed: row.id !== receiverId };
    }

    await transaction.query(
      `INSERT INTO controlled_publication_effects
         (id, receiver_namespace, idempotency_key, request_hash, payload_json, receipt_json)
       VALUES ($1, $2, NULL, $3, $4::jsonb, $5::jsonb)`,
      [receiverId, intent.receiverNamespace, intent.requestHash, JSON.stringify(payload), JSON.stringify(receipt)],
    );
    return { receiverId, receipt, replayed: false };
  });
}

export async function executeToolOperation(
  database: Database,
  operation: ClaimedOperation,
  faultHooks?: ExecutionFaultHooks,
): Promise<Record<string, unknown>> {
  if (operation.handler !== "publish-report" && operation.handler !== "publish-approved-report") {
    throw new PermanentOperationError(`Unsupported tool handler: ${operation.handler}`);
  }
  if (operation.handler === "publish-approved-report") {
    const report = operation.input.report;
    const publication = operation.input.publication;
    const sourceSet = operation.input.sourceSet;
    const binding = operation.input.approvalBinding;
    if (
      report === null || typeof report !== "object" || Array.isArray(report) ||
      publication === null || typeof publication !== "object" || Array.isArray(publication) ||
      sourceSet === null || typeof sourceSet !== "object" || Array.isArray(sourceSet) ||
      binding === null || typeof binding !== "object" || Array.isArray(binding)
    ) {
      throw new PermanentOperationError("Approved publication payload is malformed", "INVALID_PUBLICATION_BINDING");
    }
    const typedReport = report as Record<string, unknown>;
    const typedPublication = publication as Record<string, unknown>;
    const typedSourceSet = sourceSet as Record<string, unknown>;
    const typedBinding = binding as Record<string, unknown>;
    const reportContent = typedReport.content;
    const reportHash = typedReport.sha256;
    const publicationTarget = typedPublication.target;
    const corpusHash = typedSourceSet.corpusHash;
    if (
      typeof reportContent !== "string" || typeof reportHash !== "string" ||
      createHash("sha256").update(reportContent, "utf8").digest("hex") !== reportHash ||
      typedBinding.reportHash !== reportHash ||
      typedBinding.publicationTarget !== publicationTarget ||
      typedBinding.corpusHash !== corpusHash ||
      typedBinding.bindingHash !== hash({ reportHash, publicationTarget, corpusHash })
    ) {
      throw new PermanentOperationError("Publication binding does not match report, target, and corpus", "INVALID_PUBLICATION_BINDING");
    }
    const approval = await database.query(
      `SELECT 1
       FROM approvals a
       JOIN workflow_steps approval_step ON approval_step.id = a.step_id
       WHERE a.run_id = $1 AND a.status = 'APPROVED'
         AND approval_step.position = $2 - 1
         AND approval_step.status = 'SUCCEEDED'
         AND a.payload_hash = $3
       LIMIT 1`,
      [operation.runId, operation.position, hash(operation.input)],
    );
    if (approval.rowCount !== 1) {
      throw new PermanentOperationError("Publication is not bound to an approved payload", "PUBLICATION_NOT_APPROVED");
    }
  }
  const intent = await prepareToolExecution(database, operation);
  let result: Awaited<ReturnType<typeof publishToControlledReceiver>>;
  try {
    result = await publishToControlledReceiver(database, intent, operation.input);
    await faultHooks?.hit("after-receiver-commit", operation);
  } catch (error) {
    if (error instanceof ConflictError) {
      throw new PermanentOperationError(error.message, "TOOL_IDENTITY_CONFLICT");
    }
    if (operation.effectClass === "UNSAFE_WRITE" || operation.effectClass === "RECONCILIABLE_WRITE") {
      throw new UnknownEffectError("Receiver outcome is ambiguous", error);
    }
    throw new RetryableOperationError("Receiver request did not produce a confirmed result", "RECEIVER_UNAVAILABLE");
  }
  return {
    published: true,
    receiverId: result.receiverId,
    receipt: result.receipt,
    receiverReplayed: result.replayed,
  };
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

export type OperationErrorClass = "TRANSIENT" | "PERMANENT" | "TIMEOUT";

export interface OperationFailure {
  code: string;
  errorClass: OperationErrorClass;
  message: string;
  retryable: boolean;
  retryAfterMs?: number | undefined;
}

export class RetryableOperationError extends Error {
  constructor(
    message: string,
    readonly code = "TRANSIENT_OPERATION_ERROR",
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class PermanentOperationError extends Error {
  constructor(message: string, readonly code = "PERMANENT_OPERATION_ERROR") {
    super(message);
  }
}

export class AttemptTimeoutError extends Error {
  constructor(message = "Operation attempt deadline exceeded") {
    super(message);
  }
}

export class UnknownEffectError extends Error {
  constructor(message: string, readonly causeValue?: unknown) {
    super(message);
  }
}

/**
 * Thrown by the worker after enforceRunBudget has already moved the run to
 * BUDGET_EXCEEDED. The run is terminal, so this must not go through failure settlement.
 */
export class BudgetExceededError extends Error {
  constructor(readonly check: RunBudgetCheck) {
    super(`Run budget exceeded (${check.phase})`);
    this.name = "BudgetExceededError";
  }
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

function retryDelayMs(row: LockedFailureState, retryAfterMs?: number): number {
  const exponentialCap = Math.min(
    row.retry_cap_ms,
    row.retry_initial_ms * row.retry_multiplier ** Math.max(0, row.attempt_count - 1),
  );
  const sampled = exponentialCap <= 0 ? 0 : randomInt(Math.floor(exponentialCap) + 1);
  return Math.max(sampled, retryAfterMs ?? 0);
}

async function cancelLockedOperation(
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

export async function settleUnknownToolOutcome(
  database: Database,
  operation: ClaimedOperation,
  error: UnknownEffectError,
) {
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid
       FROM workflow_runs wr JOIN workflow_steps ws ON ws.run_id = wr.id
       WHERE wr.id = $1 AND ws.id = $2 FOR UPDATE OF wr, ws`,
      [operation.runId, operation.operationId],
    );
    const row = locked.rows[0];
    if (
      !row || row.lifecycle !== "OPEN" || row.status !== "RUNNING" ||
      row.lease_owner !== operation.workerId || row.lease_epoch !== operation.leaseEpoch ||
      !row.lease_valid
    ) {
      throw new ConflictError("Unknown tool outcome rejected by lease fencing");
    }
    if (row.control === "CANCEL_REQUESTED") {
      return cancelLockedOperation(transaction, operation);
    }
    const failure = {
      code: "EFFECT_OUTCOME_UNKNOWN",
      effectClass: operation.effectClass,
      message: error.message.slice(0, 1_000),
    };
    await transaction.query(
      `UPDATE step_attempts SET status = 'FAILED', finished_at = now(),
         error_class = 'TIMEOUT', retryable = false, error_json = $1::jsonb
       WHERE id = $2 AND status = 'RUNNING'`,
      [JSON.stringify(failure), operation.attemptId],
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
      `UPDATE workflow_steps SET status = 'UNKNOWN', lease_owner = NULL,
         lease_expires_at = NULL, next_attempt_at = NULL, failure_json = $1::jsonb
       WHERE id = $2`,
      [JSON.stringify(failure), operation.operationId],
    );
    if (row.deadline_valid) {
      await transaction.query(
        `UPDATE workflow_runs SET wait_reason = 'RECONCILIATION',
           control = CASE WHEN control = 'PAUSE_REQUESTED' THEN 'PAUSED' ELSE control END
         WHERE id = $1`,
        [operation.runId],
      );
    } else {
      await transaction.query(
        `UPDATE workflow_runs SET lifecycle = 'TIMED_OUT', wait_reason = 'NONE',
           failure_json = jsonb_build_object('code', 'RUN_DEADLINE_EXCEEDED'),
           finished_at = now() WHERE id = $1`,
        [operation.runId],
      );
    }
    const sequence = await nextEventSequence(transaction, operation.runId);
    await transaction.query(
      `INSERT INTO audit_events
         (id, run_id, sequence, step_id, attempt_id, type, payload_json)
       VALUES ($1, $2, $3, $4, $5, 'EFFECT_OUTCOME_UNKNOWN', $6::jsonb)`,
      [
        randomUUID(),
        operation.runId,
        sequence,
        operation.operationId,
        operation.attemptId,
        JSON.stringify(failure),
      ],
    );
    return { unknown: true, timedOut: !row.deadline_valid };
  });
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
async function terminateRun(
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

export interface RunBudgetCheck {
  phase: "before-call" | "after-response";
  exceeded: boolean;
  tokensUsed: number;
  maxTokens: number | null;
  costUsd: number | null;
  maxCostUsd: number | null;
  /** Billed calls with no reported counts; they cannot be charged against the budget. */
  unreportedCalls: number;
  /**
   * Answered calls a cost-limited run cannot price. Any such call stops the run. Calls that were
   * rejected, timed out or were lost in a crash are only counted in unreportedCalls, so that a
   * cost limit does not turn every retryable failure into a dead run.
   */
  unpricedCalls: number;
}

export interface BudgetUsage {
  provider: string;
  /** Model the provider reported, often a dated version of the one requested. */
  model: string;
  /** Model the workflow asked for; prices are configured and snapshotted under this name. */
  requestedModel?: string;
  /** False when no response arrived (rejected, timed out, lost). */
  answered?: boolean;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
}

async function loadBudgetUsage(database: Queryable, runId: string): Promise<BudgetUsage[]> {
  const usage = await database.query<Required<BudgetUsage>>(
    `SELECT ur.provider, ur.model, pc.requested_model AS "requestedModel",
       (pc.status = 'SUCCEEDED') AS answered, ur.input_tokens AS "inputTokens", ur.output_tokens AS "outputTokens",
       ur.cached_input_tokens AS "cachedInputTokens"
     FROM usage_records ur JOIN provider_calls pc ON pc.id = ur.provider_call_id
     WHERE ur.run_id = $1`,
    [runId],
  );
  return usage.rows;
}

/**
 * Totals a run's billed usage (input + output tokens, and cost from the run's price
 * snapshot) and compares it with the run budget. Pure, so it is unit-testable.
 * Before a call a run is over budget once usage reaches the limit (another call can only
 * add tokens); after a response only when usage exceeds it, so a call that lands exactly
 * on the budget still completes its step.
 */
export function evaluateRunBudget(
  phase: RunBudgetCheck["phase"],
  budget: { maxTokens: number | null; maxCostUsd: number | null },
  usage: ReadonlyArray<BudgetUsage>,
  prices: Record<string, ModelPrice> | null,
): RunBudgetCheck {
  let tokensUsed = 0;
  let costUsd = prices ? 0 : null;
  let unreportedCalls = 0;
  let unpricedCalls = 0;
  for (const record of usage) {
    if (record.inputTokens === null && record.outputTokens === null) {
      unreportedCalls += 1;
      if (costUsd !== null && record.answered !== false) unpricedCalls += 1;
      continue;
    }
    tokensUsed += (record.inputTokens ?? 0) + (record.outputTokens ?? 0);
    if (costUsd === null) continue;
    const price = prices?.[`${record.provider}/${record.requestedModel ?? record.model}`];
    const cost = price ? usageCostUsd(record, price) : null;
    if (cost === null) unpricedCalls += 1;
    else costUsd += cost;
  }
  const over = (used: number, max: number) => (phase === "before-call" ? used >= max : used > max);
  const exceeded =
    (budget.maxTokens !== null && over(tokensUsed, budget.maxTokens)) ||
    (budget.maxCostUsd !== null && (costUsd === null || unpricedCalls > 0 || over(costUsd, budget.maxCostUsd)));
  return { phase, exceeded, tokensUsed, maxTokens: budget.maxTokens, costUsd, maxCostUsd: budget.maxCostUsd, unreportedCalls, unpricedCalls };
}

/**
 * Enforces the run budget from persisted usage_records (brief §2.5), under the lease
 * fence, before each LLM call and after each response. On a breach the run is moved to
 * BUDGET_EXCEEDED in this transaction; the caller then throws BudgetExceededError.
 * Unbudgeted runs return immediately without touching the database.
 */
export async function enforceRunBudget(
  database: Database,
  operation: ClaimedOperation,
  phase: RunBudgetCheck["phase"],
  /** before-call: the just-begun provider call, closed as never sent on a breach. */
  unsentProviderCallId?: string,
): Promise<RunBudgetCheck | null> {
  const budget = operation.budget;
  if (!budget || (budget.maxTokens === null && budget.maxCostUsd === null)) return null;
  return withTransaction(database, async (transaction) => {
    const fence = await transaction.query<{
      lifecycle: string;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
      price_table_json: Record<string, ModelPrice> | null;
    }>(
      `SELECT wr.lifecycle, ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status,
         wr.price_table_json
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const row = fence.rows[0];
    if (
      !row || row.lifecycle !== "OPEN" || row.step_status !== "RUNNING" ||
      row.lease_owner !== operation.workerId || row.lease_epoch !== operation.leaseEpoch ||
      !row.lease_valid || row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Budget enforcement rejected by lease fencing");
    }
    const check = evaluateRunBudget(phase, budget, await loadBudgetUsage(transaction, operation.runId), row.price_table_json);
    if (check.exceeded && unsentProviderCallId) {
      // The request was never sent, so nothing was billed: no usage record is written.
      await transaction.query(
        `UPDATE provider_calls SET status = 'FAILED', finished_at = now(),
           error_json = '{"code":"RUN_BUDGET_EXCEEDED","sent":false}'::jsonb
         WHERE id = $1 AND attempt_id = $2 AND status = 'IN_FLIGHT'`,
        [unsentProviderCallId, operation.attemptId],
      );
    }
    if (check.exceeded) {
      const failure = { code: "RUN_BUDGET_EXCEEDED" };
      const detail = { ...failure, ...check, stepId: operation.operationId, stepKey: operation.nodeKey };
      await terminateRun(transaction, operation.runId, {
        lifecycle: "BUDGET_EXCEEDED",
        attemptErrorClass: "PERMANENT",
        stepFailure: failure,
        runFailure: detail,
        eventType: "RUN_BUDGET_EXCEEDED",
        eventPayload: detail,
        stepId: operation.operationId,
        attemptId: operation.attemptId,
      });
    }
    return check;
  });
}

export interface BeginHarnessLlmInput {
  ordinal: number;
  turn: number;
  maxTurns: number;
  provider: string;
  adapterVersion: string;
  model: string;
  /** Legacy (v1) hash input: the provider request without tools. */
  request: Record<string, unknown>;
  /**
   * v2 hash input: everything that determines the provider response (provider,
   * adapter version, model, instructions, messages, tool definitions, params,
   * opaque state). When present, new journal rows are bound to sha256 of its
   * canonical JSON so a response is never replayed for a different request.
   */
  journalKey?: Record<string, unknown>;
}

export interface HarnessReplaySavedUsage {
  sourceProviderCallId: string;
  provenance: "reported" | "estimated" | "unknown";
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export type HarnessCacheLookup = "HIT" | "MISS" | "OFF";

export type BegunHarnessLlmOperation =
  | {
      replayed: true;
      harnessOperationId: string;
      output: Record<string, unknown>;
      continuationState: Record<string, unknown> | null;
      savedUsage: HarnessReplaySavedUsage | null;
      /** Set when this request was answered from the response cache rather than the journal. */
      cacheHit: { scope: "run" | "version"; sourceHarnessOperationId: string } | null;
    }
  | {
      replayed: false;
      harnessOperationId: string;
      providerCallId: string;
      logicalOperationId: string;
      /** Earlier IN_FLIGHT calls whose outcome was lost (journal_orphaned) and are re-issued now. */
      orphanedCalls: number;
      /** Cache decision for this logical operation; null for legacy (v1-hash) operations. */
      cacheLookup: HarnessCacheLookup | null;
    };

/** Journal hash for an LLM request. v2 covers provider, tools, and params; v1 is the legacy request hash. */
export function harnessLlmRequestHash(
  input: Pick<BeginHarnessLlmInput, "request" | "journalKey">,
  version: 1 | 2,
): string | null {
  if (version === 1) return hash(input.request);
  return input.journalKey === undefined ? null : hash(input.journalKey);
}

/**
 * Creates one durable LLM logical operation and one physical provider-call record.
 * A completed logical operation is replayed without contacting the provider again;
 * each replaying attempt is recorded in harness_replays with the tokens it saved.
 */
export async function beginHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessLlmInput,
): Promise<BegunHarnessLlmOperation> {
  return tracer.startActiveSpan("agentflow.harness.llm.begin", async (span) => {
    try {
      setExecutionSpanAttributes(span, {
        runId: operation.runId,
        stepId: operation.operationId,
        stepKey: operation.nodeKey,
        attemptId: operation.attemptId,
        leaseEpoch: operation.leaseEpoch,
      });
      const begun = await beginHarnessLlmOperationInTransaction(database, operation, input);
      const savedTokens = begun.replayed
        ? (begun.savedUsage?.inputTokens ?? 0) + (begun.savedUsage?.outputTokens ?? 0)
        : 0;
      if (begun.replayed && begun.cacheHit) {
        span.setAttribute("agentflow.llm.journal.replayed", false);
        span.setAttribute("agentflow.llm.cache.result", "hit");
        span.setAttribute("agentflow.llm.cache.scope", begun.cacheHit.scope);
        span.setAttribute("agentflow.llm.tokens_saved_by_cache", savedTokens);
      } else if (begun.replayed) {
        span.setAttribute("agentflow.llm.journal.replayed", true);
        span.setAttribute("agentflow.llm.tokens_saved_by_replay", savedTokens);
      } else {
        span.setAttribute("agentflow.llm.journal.replayed", false);
        span.setAttribute("agentflow.llm.journal.orphaned_calls", begun.orphanedCalls);
        if (begun.cacheLookup) span.setAttribute("agentflow.llm.cache.result", begun.cacheLookup.toLowerCase());
      }
      return begun;
    } finally {
      span.end();
    }
  });
}

async function beginHarnessLlmOperationInTransaction(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessLlmInput,
): Promise<BegunHarnessLlmOperation> {
  if (operation.kind !== "AGENT") throw new ConflictError("Harness LLM operation requires an agent step");
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0) {
    throw new ConflictError("Harness operation ordinal must be a non-negative integer");
  }
  if (!Number.isInteger(input.turn) || !Number.isInteger(input.maxTurns) ||
      input.turn < 1 || input.maxTurns < 1 || input.turn > input.maxTurns) {
    throw new ConflictError("Harness operation exceeds its bounded turn policy");
  }
  return withTransaction(database, async (transaction) => {
    const fence = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const fenced = fence.rows[0];
    if (
      !fenced || fenced.lifecycle !== "OPEN" || !allowsClaimedWork(fenced.control) ||
      !fenced.deadline_valid || fenced.step_status !== "RUNNING" ||
      fenced.lease_owner !== operation.workerId || fenced.lease_epoch !== operation.leaseEpoch ||
      !fenced.lease_valid || fenced.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Harness operation rejected by lease fencing");
    }

    const hashVersion: 1 | 2 = input.journalKey === undefined ? 1 : 2;
    const requestHash = harnessLlmRequestHash(input, hashVersion)!;
    const proposedId = randomUUID();
    await transaction.query(
      `INSERT INTO harness_operations
         (id, run_id, step_id, ordinal, kind, turn, max_turns, status, request_hash,
          request_hash_version)
       VALUES ($1, $2, $3, $4, 'LLM', $5, $6, 'PENDING', $7, $8)
       ON CONFLICT (step_id, ordinal) DO NOTHING`,
      [
        proposedId,
        operation.runId,
        operation.operationId,
        input.ordinal,
        input.turn,
        input.maxTurns,
        requestHash,
        hashVersion,
      ],
    );
    const existing = await transaction.query<{
      id: string;
      kind: string;
      turn: number;
      max_turns: number;
      request_hash: string;
      request_hash_version: number;
      status: string;
      output_json: Record<string, unknown> | null;
      continuation_state_json: Record<string, unknown> | null;
      cache_lookup: HarnessCacheLookup | null;
    }>(
      `SELECT id, kind, turn, max_turns, request_hash, request_hash_version, status,
         output_json, continuation_state_json, cache_lookup
       FROM harness_operations WHERE step_id = $1 AND ordinal = $2 FOR UPDATE`,
      [operation.operationId, input.ordinal],
    );
    const logical = existing.rows[0]!;
    // Compare against the hash version the row was written with, so rows created
    // before migration 0014 (v1) still replay; a mismatch never replays.
    const storedVersion: 1 | 2 = logical.request_hash_version === 2 ? 2 : 1;
    if (
      logical.kind !== "LLM" || logical.turn !== input.turn ||
      logical.max_turns !== input.maxTurns ||
      logical.request_hash !== harnessLlmRequestHash(input, storedVersion)
    ) {
      throw new ConflictError("Harness operation identity is bound to different request data");
    }
    if (logical.status === "SUCCEEDED") {
      if (!logical.output_json) throw new ConflictError("Completed harness operation has no output");
      // A row that was itself answered from the cache has no provider call of its own,
      // so replaying it records nothing new (its saving was counted at the cache hit).
      const savedUsage = await recordHarnessReplay(transaction, operation, logical.id, logical.id, "JOURNAL");
      return {
        replayed: true,
        harnessOperationId: logical.id,
        output: logical.output_json,
        continuationState: logical.continuation_state_json,
        savedUsage,
        cacheHit: null,
      };
    }

    // Response cache (brief §2.2): decided once per logical operation, before its first
    // provider call, inside the same fenced transaction. Only v2 hashes participate,
    // because only they bind provider, tools, and sampling parameters.
    let cacheLookup: HarnessCacheLookup | null = logical.cache_lookup;
    if (cacheLookup === null && storedVersion === 2) {
      const scope = await workflowCacheScope(transaction, operation.runId);
      if (scope === "off") {
        cacheLookup = "OFF";
      } else {
        const cached = await findCachedLlmResponse(transaction, {
          requestHash: logical.request_hash,
          excludeId: logical.id,
          runId: operation.runId,
          scope,
        });
        if (cached) {
          await transaction.query(
            `UPDATE harness_operations SET status = 'SUCCEEDED', output_json = $1::jsonb,
               continuation_state_json = $2::jsonb, completed_at = now(), cache_lookup = 'HIT'
             WHERE id = $3`,
            [
              JSON.stringify(cached.output_json),
              cached.continuation_state_json === null ? null : JSON.stringify(cached.continuation_state_json),
              logical.id,
            ],
          );
          const hitScope = cached.run_id === operation.runId ? "run" : "version";
          const savedUsage = await recordHarnessReplay(
            transaction, operation, logical.id, cached.id, hitScope === "run" ? "CACHE_RUN" : "CACHE_VERSION",
          );
          return {
            replayed: true,
            harnessOperationId: logical.id,
            output: cached.output_json,
            continuationState: cached.continuation_state_json,
            savedUsage,
            cacheHit: { scope: hitScope, sourceHarnessOperationId: cached.id },
          };
        }
        cacheLookup = "MISS";
      }
      await transaction.query("UPDATE harness_operations SET cache_lookup = $1 WHERE id = $2", [cacheLookup, logical.id]);
    }

    const duplicateAttempt = await transaction.query(
      `SELECT 1 FROM provider_calls
       WHERE harness_operation_id = $1 AND attempt_id = $2 LIMIT 1`,
      [logical.id, operation.attemptId],
    );
    if (duplicateAttempt.rowCount !== 0) {
      throw new ConflictError("This attempt already started the provider call");
    }
    const unresolvedCalls = await transaction.query<{
      id: string;
      attempt_id: string;
      provider: string;
      requested_model: string;
    }>(
      `SELECT id, attempt_id, provider, requested_model FROM provider_calls
       WHERE harness_operation_id = $1 AND status = 'IN_FLIGHT' FOR UPDATE`,
      [logical.id],
    );
    await transaction.query(
      `UPDATE provider_calls SET status = 'UNKNOWN', finished_at = now(),
         error_json = '{"code":"PROVIDER_RESPONSE_LOST"}'::jsonb
       WHERE harness_operation_id = $1 AND status = 'IN_FLIGHT'`,
      [logical.id],
    );
    for (const unresolved of unresolvedCalls.rows) {
      await transaction.query(
        `INSERT INTO usage_records
           (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
            provenance, raw_usage_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'unknown',
           '{"unknownDueTo":"PROVIDER_RESPONSE_LOST"}'::jsonb)
         ON CONFLICT (provider_call_id) DO NOTHING`,
        [
          randomUUID(), operation.runId, operation.operationId, unresolved.attempt_id,
          unresolved.id, unresolved.provider, unresolved.requested_model,
        ],
      );
      // journal_orphaned: the response never reached the journal, so the call is re-issued below.
      const sequence = await nextEventSequence(transaction, operation.runId);
      await transaction.query(
        `INSERT INTO audit_events
           (id, run_id, sequence, step_id, attempt_id, type, payload_json)
         VALUES ($1, $2, $3, $4, $5, 'LLM_JOURNAL_ORPHANED', $6::jsonb)`,
        [
          randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId,
          JSON.stringify({
            harnessOperationId: logical.id,
            orphanedProviderCallId: unresolved.id,
            orphanedAttemptId: unresolved.attempt_id,
          }),
        ],
      );
    }
    const callCount = await transaction.query<{ next_call: number }>(
      `SELECT COALESCE(MAX(call_no), 0)::integer + 1 AS next_call
       FROM provider_calls WHERE harness_operation_id = $1`,
      [logical.id],
    );
    const providerCallId = randomUUID();
    await transaction.query(
      `INSERT INTO provider_calls
         (id, harness_operation_id, step_id, attempt_id, call_no, provider,
          adapter_version, requested_model, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'IN_FLIGHT')`,
      [
        providerCallId,
        logical.id,
        operation.operationId,
        operation.attemptId,
        callCount.rows[0]?.next_call ?? 1,
        input.provider,
        input.adapterVersion,
        input.model,
      ],
    );
    await transaction.query(
      "UPDATE harness_operations SET status = 'RUNNING' WHERE id = $1",
      [logical.id],
    );
    return {
      replayed: false,
      harnessOperationId: logical.id,
      providerCallId,
      logicalOperationId: logical.id,
      orphanedCalls: unresolvedCalls.rows.length,
      cacheLookup,
    };
  });
}

/** The run's workflow-version cache scope; absent in the definition means "run". */
async function workflowCacheScope(transaction: Transaction, runId: string): Promise<"run" | "version" | "off"> {
  const result = await transaction.query<{ scope: string | null }>(
    `SELECT wv.definition_json->>'cacheScope' AS scope
     FROM workflow_runs wr JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     WHERE wr.id = $1`,
    [runId],
  );
  const scope = result.rows[0]?.scope;
  return scope === "version" || scope === "off" ? scope : "run";
}

/**
 * Newest accepted LLM response for an identical v2 request: within the run, or (for
 * "version") within any run of the same immutable workflow version, preferring the
 * same run. Only operations whose own provider call was accepted can be a source, so
 * every cached response traces back to one real, billed provider call.
 */
async function findCachedLlmResponse(
  transaction: Transaction,
  input: { requestHash: string; excludeId: string; runId: string; scope: "run" | "version" },
) {
  const result = await transaction.query<{
    id: string;
    run_id: string;
    output_json: Record<string, unknown>;
    continuation_state_json: Record<string, unknown> | null;
  }>(
    `SELECT ho.id, ho.run_id, ho.output_json, ho.continuation_state_json
     FROM harness_operations ho
     JOIN workflow_runs wr ON wr.id = ho.run_id
     WHERE ho.kind = 'LLM' AND ho.status = 'SUCCEEDED' AND ho.request_hash_version = 2
       AND ho.request_hash = $1 AND ho.id <> $2 AND ho.output_json IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM provider_calls pc
         WHERE pc.harness_operation_id = ho.id AND pc.status = 'SUCCEEDED' AND pc.accepted
       )
       AND (
         ho.run_id = $3
         OR ($4 = 'version' AND wr.workflow_version_id =
               (SELECT workflow_version_id FROM workflow_runs WHERE id = $3))
       )
     ORDER BY (ho.run_id = $3) DESC, ho.completed_at DESC, ho.id
     LIMIT 1`,
    [input.requestHash, input.excludeId, input.runId, input.scope],
  );
  return result.rows[0] ?? null;
}

type HarnessReplaySource = "JOURNAL" | "CACHE_RUN" | "CACHE_VERSION";

/**
 * Records that this attempt reused an accepted response instead of calling the
 * provider: a journal replay of the same logical operation, or a cache hit on an
 * identical earlier request (`sourceOperationId`). Saved tokens are copied from the
 * source call's billed usage record, provenance included; usage_records is never
 * written for a reuse.
 */
async function recordHarnessReplay(
  transaction: Transaction,
  operation: ClaimedOperation,
  harnessOperationId: string,
  sourceOperationId: string,
  source: HarnessReplaySource,
): Promise<HarnessReplaySavedUsage | null> {
  const sourceCall = await transaction.query<{
    provider_call_id: string;
    provider: string;
    model: string;
    provenance: "reported" | "estimated" | "unknown" | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cached_input_tokens: number | null;
    reasoning_tokens: number | null;
    total_tokens: number | null;
  }>(
    `SELECT pc.id AS provider_call_id, pc.provider,
       COALESCE(ur.model, pc.resolved_model, pc.requested_model) AS model,
       ur.provenance, ur.input_tokens, ur.output_tokens, ur.cached_input_tokens,
       ur.reasoning_tokens, ur.total_tokens
     FROM provider_calls pc
     LEFT JOIN usage_records ur ON ur.provider_call_id = pc.id
     WHERE pc.harness_operation_id = $1 AND pc.status = 'SUCCEEDED' AND pc.accepted
     ORDER BY pc.call_no DESC LIMIT 1`,
    [sourceOperationId],
  );
  const row = sourceCall.rows[0];
  if (!row) return null;
  const savedUsage: HarnessReplaySavedUsage = {
    sourceProviderCallId: row.provider_call_id,
    provenance: row.provenance ?? "unknown",
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedInputTokens: row.cached_input_tokens,
    reasoningTokens: row.reasoning_tokens,
    totalTokens: row.total_tokens,
  };
  const inserted = await transaction.query(
    `INSERT INTO harness_replays
       (id, run_id, step_id, attempt_id, harness_operation_id, source_provider_call_id,
        provider, model, provenance, saved_input_tokens, saved_output_tokens,
        saved_cached_input_tokens, saved_reasoning_tokens, saved_total_tokens,
        source, source_harness_operation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (harness_operation_id, attempt_id) DO NOTHING`,
    [
      randomUUID(), operation.runId, operation.operationId, operation.attemptId,
      harnessOperationId, row.provider_call_id, row.provider, row.model,
      savedUsage.provenance, savedUsage.inputTokens, savedUsage.outputTokens,
      savedUsage.cachedInputTokens, savedUsage.reasoningTokens, savedUsage.totalTokens,
      source, source === "JOURNAL" ? null : sourceOperationId,
    ],
  );
  if (inserted.rowCount === 1) {
    const sequence = await nextEventSequence(transaction, operation.runId);
    await transaction.query(
      `INSERT INTO audit_events
         (id, run_id, sequence, step_id, attempt_id, type, payload_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId,
        source === "JOURNAL" ? "LLM_JOURNAL_REPLAYED" : "LLM_CACHE_HIT",
        JSON.stringify({
          harnessOperationId,
          ...(source === "JOURNAL" ? {} : { source, sourceHarnessOperationId: sourceOperationId }),
          ...savedUsage,
        }),
      ],
    );
  }
  return savedUsage;
}

export interface CompleteHarnessLlmInput {
  output: Record<string, unknown>;
  continuationState: Record<string, unknown> | null;
  providerRequestId: string | null;
  resolvedModel: string;
  finishReason: string;
  usage: {
    provenance: "reported" | "estimated" | "unknown";
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    reasoningTokens: number | null;
    /** Provider-reported total, verbatim; absent or null when not reported. */
    totalTokens?: number | null;
    raw: Record<string, unknown>;
  };
}

/** Commits response, opaque continuation state, and usage under the active lease. */
export async function completeHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  input: CompleteHarnessLlmInput,
) {
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<{
      harness_operation_id: string;
      provider: string;
      requested_model: string;
      call_status: string;
      operation_status: string;
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT pc.harness_operation_id, pc.provider, pc.requested_model,
         pc.status AS call_status, ho.status AS operation_status,
         wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM provider_calls pc
       JOIN harness_operations ho ON ho.id = pc.harness_operation_id
       JOIN workflow_steps ws ON ws.id = pc.step_id
       JOIN workflow_runs wr ON wr.id = ws.run_id
       JOIN step_attempts sa ON sa.id = pc.attempt_id
       WHERE pc.id = $1 AND pc.attempt_id = $2 AND pc.step_id = $3
       FOR UPDATE OF pc, ho, wr, ws, sa`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = locked.rows[0];
    if (
      !row || row.call_status !== "IN_FLIGHT" || row.operation_status !== "RUNNING" ||
      row.lifecycle !== "OPEN" || !allowsClaimedWork(row.control) || !row.deadline_valid ||
      row.step_status !== "RUNNING" || row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch || !row.lease_valid ||
      row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Provider response rejected by lease fencing");
    }
    await transaction.query(
      `UPDATE provider_calls SET status = 'SUCCEEDED', provider_request_id = $1,
         resolved_model = $2, finish_reason = $3, accepted = true, finished_at = now()
       WHERE id = $4`,
      [input.providerRequestId, input.resolvedModel, input.finishReason, providerCallId],
    );
    await transaction.query(
      `UPDATE harness_operations SET status = 'SUCCEEDED', output_json = $1::jsonb,
         continuation_state_json = $2::jsonb, completed_at = now()
       WHERE id = $3`,
      [
        JSON.stringify(input.output),
        input.continuationState === null ? null : JSON.stringify(input.continuationState),
        row.harness_operation_id,
      ],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, input_tokens, output_tokens, cached_input_tokens,
          reasoning_tokens, total_tokens, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
      [
        randomUUID(),
        operation.runId,
        operation.operationId,
        operation.attemptId,
        providerCallId,
        row.provider,
        input.resolvedModel || row.requested_model,
        input.usage.provenance,
        input.usage.inputTokens,
        input.usage.outputTokens,
        input.usage.cachedInputTokens,
        input.usage.reasoningTokens,
        input.usage.totalTokens ?? null,
        JSON.stringify(input.usage.raw),
      ],
    );
    return { harnessOperationId: row.harness_operation_id, providerCallId };
  });
}

/** Records billable usage from a response that lost the lease without accepting its output. */
export async function recordUnacceptedHarnessLlmResponse(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  input: CompleteHarnessLlmInput,
) {
  return withTransaction(database, async (transaction) => {
    const result = await transaction.query<{
      provider: string;
      requested_model: string;
      status: string;
    }>(
      `SELECT provider, requested_model, status FROM provider_calls
       WHERE id = $1 AND attempt_id = $2 AND step_id = $3 FOR UPDATE`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = result.rows[0];
    if (!row || row.status !== "IN_FLIGHT") return { recorded: false };
    await transaction.query(
      `UPDATE provider_calls SET status = 'SUCCEEDED', provider_request_id = $1,
         resolved_model = $2, finish_reason = $3, accepted = false, finished_at = now()
       WHERE id = $4`,
      [input.providerRequestId, input.resolvedModel, input.finishReason, providerCallId],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, input_tokens, output_tokens, cached_input_tokens,
          reasoning_tokens, total_tokens, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
       ON CONFLICT (provider_call_id) DO NOTHING`,
      [
        randomUUID(), operation.runId, operation.operationId, operation.attemptId,
        providerCallId, row.provider, input.resolvedModel || row.requested_model,
        input.usage.provenance, input.usage.inputTokens, input.usage.outputTokens,
        input.usage.cachedInputTokens, input.usage.reasoningTokens,
        input.usage.totalTokens ?? null, JSON.stringify(input.usage.raw),
      ],
    );
    return { recorded: true };
  });
}

export async function failHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  failure: { code: string; message: string; outcomeUnknown: boolean },
) {
  return withTransaction(database, async (transaction) => {
    const result = await transaction.query<{
      harness_operation_id: string;
      provider: string;
      requested_model: string;
      status: string;
    }>(
      `SELECT harness_operation_id, provider, requested_model, status
       FROM provider_calls
       WHERE id = $1 AND attempt_id = $2 AND step_id = $3
       FOR UPDATE`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = result.rows[0];
    if (!row || row.status !== "IN_FLIGHT") {
      throw new ConflictError("Provider failure is no longer authoritative");
    }
    const status = failure.outcomeUnknown ? "UNKNOWN" : "FAILED";
    await transaction.query(
      `UPDATE provider_calls SET status = $1, error_json = $2::jsonb, finished_at = now()
       WHERE id = $3`,
      [status, JSON.stringify({ code: failure.code, message: failure.message.slice(0, 1_000) }), providerCallId],
    );
    await transaction.query(
      `UPDATE harness_operations ho SET status = 'PENDING'
       WHERE ho.id = $1 AND ho.status = 'RUNNING'
         AND NOT EXISTS (
           SELECT 1 FROM provider_calls pc
           WHERE pc.harness_operation_id = ho.id AND pc.id <> $2
             AND pc.status IN ('IN_FLIGHT', 'SUCCEEDED')
         )`,
      [row.harness_operation_id, providerCallId],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'unknown', $8::jsonb)`,
      [
        randomUUID(), operation.runId, operation.operationId, operation.attemptId,
        providerCallId, row.provider, row.requested_model,
        JSON.stringify({ unknownDueTo: failure.code }),
      ],
    );
    return { providerCallId, status };
  });
}

export interface BeginHarnessToolInput {
  ordinal: number;
  turn: number;
  maxTurns: number;
  request: Record<string, unknown>;
}

export type BegunHarnessToolOperation =
  | { replayed: true; harnessOperationId: string; output: Record<string, unknown> }
  | { replayed: false; harnessOperationId: string; logicalOperationId: string };

export async function beginHarnessToolOperation(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessToolInput,
): Promise<BegunHarnessToolOperation> {
  if (operation.kind !== "AGENT") throw new ConflictError("Harness tool operation requires an agent step");
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0 ||
      !Number.isInteger(input.turn) || !Number.isInteger(input.maxTurns) ||
      input.turn < 1 || input.maxTurns < 1 || input.turn > input.maxTurns) {
    throw new ConflictError("Invalid bounded harness tool operation identity");
  }
  return withTransaction(database, async (transaction) => {
    const fence = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const row = fence.rows[0];
    if (
      !row || row.lifecycle !== "OPEN" || !allowsClaimedWork(row.control) || !row.deadline_valid ||
      row.step_status !== "RUNNING" || row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch || !row.lease_valid || row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Harness tool operation rejected by lease fencing");
    }
    const requestHash = hash(input.request);
    const proposedId = randomUUID();
    await transaction.query(
      `INSERT INTO harness_operations
         (id, run_id, step_id, ordinal, kind, turn, max_turns, status, request_hash)
       VALUES ($1, $2, $3, $4, 'TOOL', $5, $6, 'PENDING', $7)
       ON CONFLICT (step_id, ordinal) DO NOTHING`,
      [proposedId, operation.runId, operation.operationId, input.ordinal, input.turn, input.maxTurns, requestHash],
    );
    const found = await transaction.query<{
      id: string;
      kind: string;
      turn: number;
      max_turns: number;
      request_hash: string;
      status: string;
      output_json: Record<string, unknown> | null;
    }>(
      `SELECT id, kind, turn, max_turns, request_hash, status, output_json
       FROM harness_operations WHERE step_id = $1 AND ordinal = $2 FOR UPDATE`,
      [operation.operationId, input.ordinal],
    );
    const logical = found.rows[0]!;
    if (
      logical.kind !== "TOOL" || logical.turn !== input.turn ||
      logical.max_turns !== input.maxTurns || logical.request_hash !== requestHash
    ) {
      throw new ConflictError("Harness tool identity is bound to different request data");
    }
    if (logical.status === "SUCCEEDED") {
      if (!logical.output_json) throw new ConflictError("Completed harness tool operation has no output");
      return { replayed: true, harnessOperationId: logical.id, output: logical.output_json };
    }
    await transaction.query(
      "UPDATE harness_operations SET status = 'RUNNING' WHERE id = $1",
      [logical.id],
    );
    return { replayed: false, harnessOperationId: logical.id, logicalOperationId: logical.id };
  });
}

export async function completeHarnessToolOperation(
  database: Database,
  operation: ClaimedOperation,
  harnessOperationId: string,
  output: Record<string, unknown>,
) {
  return withTransaction(database, async (transaction) => {
    const updated = await transaction.query(
      `UPDATE harness_operations ho SET status = 'SUCCEEDED', output_json = $1::jsonb,
         completed_at = now()
       FROM workflow_steps ws, workflow_runs wr, step_attempts sa
       WHERE ho.id = $2 AND ho.step_id = $3 AND ho.kind = 'TOOL' AND ho.status = 'RUNNING'
         AND ws.id = ho.step_id AND wr.id = ws.run_id AND sa.id = $4 AND sa.step_id = ws.id
         AND wr.lifecycle = 'OPEN' AND wr.control IN ('RUN', 'PAUSE_REQUESTED') AND wr.deadline_at > now()
         AND ws.status = 'RUNNING' AND ws.lease_owner = $5 AND ws.lease_epoch = $6
         AND ws.lease_expires_at > now() AND sa.status = 'RUNNING'`,
      [
        JSON.stringify(output), harnessOperationId, operation.operationId, operation.attemptId,
        operation.workerId, operation.leaseEpoch,
      ],
    );
    if (updated.rowCount !== 1) throw new ConflictError("Harness tool result rejected by lease fencing");
    return { harnessOperationId };
  });
}

export async function getRunHarnessOperations(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const result = await database.query(
    `SELECT ho.id, ho.step_id AS "stepId", ho.ordinal, ho.kind, ho.turn,
       ho.max_turns AS "maxTurns", ho.status, ho.output_json AS output,
       ho.continuation_state_json AS "continuationState", ho.created_at AS "createdAt",
       ho.completed_at AS "completedAt",
       COALESCE(jsonb_agg(jsonb_build_object(
         'id', pc.id, 'attemptId', pc.attempt_id, 'callNo', pc.call_no,
         'provider', pc.provider, 'adapterVersion', pc.adapter_version,
         'requestedModel', pc.requested_model, 'resolvedModel', pc.resolved_model,
         'status', pc.status, 'accepted', pc.accepted,
         'providerRequestId', pc.provider_request_id,
         'finishReason', pc.finish_reason, 'startedAt', pc.started_at,
         'finishedAt', pc.finished_at
       ) ORDER BY pc.call_no) FILTER (WHERE pc.id IS NOT NULL), '[]'::jsonb) AS calls
     FROM harness_operations ho
     JOIN workflow_steps ws ON ws.id = ho.step_id
     LEFT JOIN provider_calls pc ON pc.harness_operation_id = ho.id
     WHERE ho.run_id = $1
     GROUP BY ho.id, ws.position
     ORDER BY ws.position, ho.ordinal`,
    [runId],
  );
  return result.rows;
}

export async function getRunUsage(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const result = await database.query(
    `SELECT id, step_id AS "stepId", attempt_id AS "attemptId",
       provider_call_id AS "providerCallId", provider, model, provenance,
       input_tokens AS "inputTokens", output_tokens AS "outputTokens",
       cached_input_tokens AS "cachedInputTokens", reasoning_tokens AS "reasoningTokens",
       total_tokens AS "totalTokens", raw_usage_json AS raw, created_at AS "createdAt"
     FROM usage_records WHERE run_id = $1 ORDER BY created_at, id`,
    [runId],
  );
  return result.rows;
}

/** Journal replays for a run: provider calls avoided and the billed tokens they would have cost. */
export async function getRunReplays(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const result = await database.query(
    `SELECT id, step_id AS "stepId", attempt_id AS "attemptId",
       harness_operation_id AS "harnessOperationId",
       source_provider_call_id AS "sourceProviderCallId", provider, model, provenance,
       saved_input_tokens AS "savedInputTokens", saved_output_tokens AS "savedOutputTokens",
       saved_cached_input_tokens AS "savedCachedInputTokens",
       saved_reasoning_tokens AS "savedReasoningTokens",
       saved_total_tokens AS "savedTotalTokens", source,
       source_harness_operation_id AS "sourceHarnessOperationId", created_at AS "createdAt"
     FROM harness_replays WHERE run_id = $1 ORDER BY created_at, id`,
    [runId],
  );
  return result.rows;
}

/** The run's budget and how much of it persisted billed usage has consumed (null when unbudgeted). */
export async function getRunBudget(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const run = await database.query<{
    max_tokens: string | null;
    max_cost_usd: string | null;
    price_table_json: Record<string, ModelPrice> | null;
  }>("SELECT max_tokens, max_cost_usd, price_table_json FROM workflow_runs WHERE id = $1", [runId]);
  const row = run.rows[0];
  if (!row) throw new NotFoundError("Run not found");
  if (row.max_tokens === null && row.max_cost_usd === null) return null;
  const check = evaluateRunBudget("after-response", {
    maxTokens: row.max_tokens === null ? null : Number(row.max_tokens),
    maxCostUsd: row.max_cost_usd === null ? null : Number(row.max_cost_usd),
  }, await loadBudgetUsage(database, runId), row.price_table_json);
  const { phase: _phase, exceeded: _exceeded, ...budget } = check;
  return budget;
}

/** The run's cache scope and each LLM logical operation's cache decision (null for legacy rows). */
export async function getRunCacheLookups(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const run = await database.query<{ scope: string | null }>(
    `SELECT wv.definition_json->>'cacheScope' AS scope
     FROM workflow_runs wr JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     WHERE wr.id = $1`,
    [runId],
  );
  if (run.rowCount === 0) throw new NotFoundError("Run not found");
  const raw = run.rows[0]!.scope;
  const scope: "run" | "version" | "off" = raw === "version" || raw === "off" ? raw : "run";
  const lookups = await database.query<{ stepId: string; cacheLookup: HarnessCacheLookup | null }>(
    `SELECT step_id AS "stepId", cache_lookup AS "cacheLookup"
     FROM harness_operations WHERE run_id = $1 AND kind = 'LLM' ORDER BY created_at, id`,
    [runId],
  );
  return { scope, lookups: lookups.rows };
}

/** Token totals for one slice of a run (whole run, one step, or one provider/model). */
export interface UsageTotals {
  billedCalls: number;
  /** Billed calls whose provider reported no token counts; they are excluded from sums, never estimated. */
  unreportedCalls: number;
  billedInputTokens: number;
  billedOutputTokens: number;
  billedCachedInputTokens: number;
  billedReasoningTokens: number;
  /** Journal replays: the same logical operation re-used after a crash or retry. */
  replayedCalls: number;
  savedByReplayInputTokens: number;
  savedByReplayOutputTokens: number;
  /** Response-cache hits: an identical earlier request answered this one (brief §2.2). */
  cacheHitCalls: number;
  savedByCacheInputTokens: number;
  savedByCacheOutputTokens: number;
}

/** Cache decisions per LLM logical operation (HIT / MISS / OFF); legacy operations are not counted. */
export interface CacheLookupCounts {
  hits: number;
  misses: number;
  off: number;
}

export interface RunUsageSummary extends UsageTotals {
  /** Count of usage records per provenance. */
  provenance: Record<"reported" | "estimated" | "unknown", number>;
  cacheScope: "run" | "version" | "off" | null;
  cacheLookups: CacheLookupCounts;
  byStep: Array<UsageTotals & { stepId: string; cacheLookups: CacheLookupCounts }>;
  byModel: Array<UsageTotals & { provider: string; model: string }>;
}

interface SummarizableUsage {
  stepId: string;
  provider: string;
  model: string;
  provenance: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
}

interface SummarizableReplay {
  stepId: string;
  provider: string;
  model: string;
  savedInputTokens: number | null;
  savedOutputTokens: number | null;
  /** JOURNAL (default) or CACHE_RUN / CACHE_VERSION. */
  source?: string;
}

interface SummarizableCache {
  scope: "run" | "version" | "off";
  lookups: ReadonlyArray<{ stepId: string; cacheLookup: HarnessCacheLookup | null }>;
}

function countLookups(lookups: SummarizableCache["lookups"]): CacheLookupCounts {
  return {
    hits: lookups.filter((l) => l.cacheLookup === "HIT").length,
    misses: lookups.filter((l) => l.cacheLookup === "MISS").length,
    off: lookups.filter((l) => l.cacheLookup === "OFF").length,
  };
}

function totalsOf(usage: ReadonlyArray<SummarizableUsage>, replays: ReadonlyArray<SummarizableReplay>): UsageTotals {
  const sum = <T>(rows: ReadonlyArray<T>, pick: (row: T) => number | null) =>
    rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
  const journal = replays.filter((r) => (r.source ?? "JOURNAL") === "JOURNAL");
  const cached = replays.filter((r) => (r.source ?? "JOURNAL") !== "JOURNAL");
  return {
    billedCalls: usage.length,
    unreportedCalls: usage.filter((r) => r.inputTokens === null && r.outputTokens === null).length,
    billedInputTokens: sum(usage, (r) => r.inputTokens),
    billedOutputTokens: sum(usage, (r) => r.outputTokens),
    billedCachedInputTokens: sum(usage, (r) => r.cachedInputTokens),
    billedReasoningTokens: sum(usage, (r) => r.reasoningTokens),
    replayedCalls: journal.length,
    savedByReplayInputTokens: sum(journal, (r) => r.savedInputTokens),
    savedByReplayOutputTokens: sum(journal, (r) => r.savedOutputTokens),
    cacheHitCalls: cached.length,
    savedByCacheInputTokens: sum(cached, (r) => r.savedInputTokens),
    savedByCacheOutputTokens: sum(cached, (r) => r.savedOutputTokens),
  };
}

export function summarizeRunUsage(
  usage: ReadonlyArray<SummarizableUsage>,
  replays: ReadonlyArray<SummarizableReplay>,
  cache: SummarizableCache | null = null,
): RunUsageSummary {
  const lookups = cache?.lookups ?? [];
  const provenance = { reported: 0, estimated: 0, unknown: 0 };
  for (const record of usage) {
    if (record.provenance === "reported" || record.provenance === "estimated" || record.provenance === "unknown") {
      provenance[record.provenance] += 1;
    }
  }
  const groupKeys = <K extends string>(key: (row: SummarizableUsage | SummarizableReplay) => K) =>
    [...new Set([...usage.map(key), ...replays.map(key)])];
  const stepIds = [...new Set([...groupKeys((row) => row.stepId), ...lookups.map((l) => l.stepId)])];
  const modelKey = (row: SummarizableUsage | SummarizableReplay) => `${row.provider}\u0000${row.model}`;
  return {
    ...totalsOf(usage, replays),
    provenance,
    cacheScope: cache?.scope ?? null,
    cacheLookups: countLookups(lookups),
    byStep: stepIds.map((stepId) => ({
      stepId,
      ...totalsOf(usage.filter((r) => r.stepId === stepId), replays.filter((r) => r.stepId === stepId)),
      cacheLookups: countLookups(lookups.filter((l) => l.stepId === stepId)),
    })),
    byModel: groupKeys(modelKey).map((key) => {
      const [provider, model] = key.split("\u0000") as [string, string];
      return {
        provider,
        model,
        ...totalsOf(usage.filter((r) => modelKey(r) === key), replays.filter((r) => modelKey(r) === key)),
      };
    }),
  };
}

export interface OwnerUsageSeries {
  from: string;
  to: string;
  /** Totals over the whole window, same shape as a run's usage summary. */
  totals: UsageTotals;
  provenance: { reported: number; estimated: number; unknown: number };
  /** One entry per UTC day in [from, to), including days with no calls. */
  days: Array<{ day: string } & UsageTotals>;
  byModel: Array<{ provider: string; model: string } & UsageTotals>;
}

/**
 * Billed usage and avoided calls across every run the owner can see, bucketed by UTC day.
 * Read-only reporting over persisted usage_records and harness_replays; billed and saved
 * figures stay separate exactly as in summarizeRunUsage.
 */
export async function getOwnerUsageSeries(
  database: Queryable,
  options: { ownerId: string; from: Date; to: Date },
): Promise<OwnerUsageSeries> {
  const scope = `JOIN workflow_runs wr ON wr.id = t.run_id
     JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     WHERE w.owner_id = $1 AND t.created_at >= $2 AND t.created_at < $3`;
  const params = [options.ownerId, options.from.toISOString(), options.to.toISOString()];
  const day = `to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`;
  const [usage, replays] = await Promise.all([
    database.query<SummarizableUsage & { day: string }>(
      `SELECT t.step_id AS "stepId", t.provider, t.model, t.provenance,
         t.input_tokens AS "inputTokens", t.output_tokens AS "outputTokens",
         t.cached_input_tokens AS "cachedInputTokens", t.reasoning_tokens AS "reasoningTokens", ${day}
       FROM usage_records t ${scope}`,
      params,
    ),
    database.query<SummarizableReplay & { day: string }>(
      `SELECT t.step_id AS "stepId", t.provider, t.model, t.source,
         t.saved_input_tokens AS "savedInputTokens", t.saved_output_tokens AS "savedOutputTokens", ${day}
       FROM harness_replays t ${scope}`,
      params,
    ),
  ]);
  const provenance = { reported: 0, estimated: 0, unknown: 0 };
  for (const record of usage.rows) {
    if (record.provenance === "reported" || record.provenance === "estimated" || record.provenance === "unknown") {
      provenance[record.provenance] += 1;
    }
  }
  const days: OwnerUsageSeries["days"] = [];
  const start = new Date(Date.UTC(options.from.getUTCFullYear(), options.from.getUTCMonth(), options.from.getUTCDate()));
  for (let cursor = start; cursor < options.to; cursor = new Date(cursor.getTime() + 86_400_000)) {
    const key = cursor.toISOString().slice(0, 10);
    days.push({
      day: key,
      ...totalsOf(usage.rows.filter((r) => r.day === key), replays.rows.filter((r) => r.day === key)),
    });
  }
  const modelKey = (row: { provider: string; model: string }) => `${row.provider}\u0000${row.model}`;
  const models = [...new Set([...usage.rows.map(modelKey), ...replays.rows.map(modelKey)])];
  return {
    from: options.from.toISOString(),
    to: options.to.toISOString(),
    totals: totalsOf(usage.rows, replays.rows),
    provenance,
    days,
    byModel: models.map((key) => {
      const [provider, model] = key.split("\u0000") as [string, string];
      return {
        provider,
        model,
        ...totalsOf(usage.rows.filter((r) => modelKey(r) === key), replays.rows.filter((r) => modelKey(r) === key)),
      };
    }),
  };
}
