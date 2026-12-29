import { randomUUID } from "node:crypto";
import { type Database, one, withTransaction } from "@agentflow/db";
import {
  defaultRetryPolicy,
  isModelAllowed,
  type ModelPriceTable,
  type RetryPolicy,
  setExecutionSpanAttributes,
  tracer,
  type WorkflowDefinition,
  workflowDefinitionSchema,
} from "@agentflow/shared";
import { agentProvidersSql, assertRunOwned, hash, materializeStep, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError, QuotaExceededError } from "./errors.js";

/** Operator ceilings applied when a run is created. An absent field is unlimited. */
export interface RunLimits {
  /** Runs one owner may have open at once. */
  maxOpenRuns?: number;
  /** Token budget given to runs that set none, and the most a run may ask for. */
  maxTokens?: number;
  /** `provider/model` entries, or `provider/*`. */
  allowedModels?: readonly string[];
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
export async function loadRun(database: Queryable, runId: string) {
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
