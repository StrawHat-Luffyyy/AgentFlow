import { randomUUID } from "node:crypto";
import { type Database, one, withTenantTransaction } from "@agentflow/db";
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
import { asTenant, agentProvidersSql, assertRunOwned, hash, materializeStep, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError, QuotaExceededError } from "./errors.js";
import { tokensUsedToday } from "./limits.js";

/** Operator ceilings applied when a run is created. An absent field is unlimited. */
export interface RunLimits {
  /** Runs one environment may have open at once, unless the environment has a limit of its own. */
  maxOpenRuns?: number;
  /** Billed tokens per UTC day, in the same way. */
  maxTokensPerDay?: number;
  /** Token budget given to runs that set none, and the most a run may ask for. */
  maxTokens?: number;
  /** `provider/model` entries, or `provider/*`. */
  allowedModels?: readonly string[];
}

export const createWorkflow = asTenant(async (
  database,
  tenant,
  /** `ownerId`: the principal creating it. */
  input: { name: string; description: string; ownerId: string },
) => {
  const id = randomUUID();
  return one<{ id: string; name: string; description: string; createdAt: Date }>(
    database,
    `INSERT INTO workflows (id, name, description, owner_id, environment_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, name, description, created_at AS "createdAt"`,
    [id, input.name, input.description, input.ownerId, tenant.environmentId],
  );
});

export interface WorkflowVersion {
  id: string;
  workflowId: string;
  version: number;
  definition: WorkflowDefinition;
  definitionHash: string;
  createdAt: Date;
}

/** Without a `version`: the one that has this definition, otherwise a new one with the next number. */
export const createWorkflowVersion = asTenant(async (
  database,
  tenant,
  workflowId: string,
  version: number | undefined,
  definitionInput: WorkflowDefinition,
) => {
  const definition = workflowDefinitionSchema.parse(definitionInput);
  const workflow = await database.query("SELECT 1 FROM workflows WHERE id = $1 AND environment_id = $2", [workflowId, tenant.environmentId]);
  if (workflow.rowCount === 0) throw new NotFoundError("Workflow not found");

  if (version === undefined) {
    // Two deployments at once must not both take the next number, or both store the same definition.
    await database.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`workflow-version:${workflowId}`]);
    // A workflow holds each definition once, so going back to an earlier one means its version.
    const { rows: [existing] } = await database.query<WorkflowVersion>(
      `SELECT id, workflow_id AS "workflowId", version, definition_json AS definition,
         definition_hash AS "definitionHash", created_at AS "createdAt"
       FROM workflow_versions WHERE workflow_id = $1 AND definition_hash = $2`,
      [workflowId, hash(definition)],
    );
    if (existing) return existing;
    version = (await one<{ next: number }>(
      database, "SELECT COALESCE(max(version), 0) + 1 AS next FROM workflow_versions WHERE workflow_id = $1", [workflowId],
    )).next;
  }

  return one<WorkflowVersion>(
    database,
    `INSERT INTO workflow_versions
       (id, workflow_id, version, definition_json, definition_hash)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     RETURNING id, workflow_id AS "workflowId", version,
       definition_json AS definition, definition_hash AS "definitionHash",
       created_at AS "createdAt"`,
    [randomUUID(), workflowId, version, JSON.stringify(definition), hash(definition)],
  );
});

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
    /** The principal starting it. */
    startedBy: string;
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
      return await withTenantTransaction(database, tenant.environmentId, async (transaction) => {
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
               EXTRACT(EPOCH FROM (wr.deadline_at - wr.created_at)) * 1000 - wr.approval_wait_ms AS deadline_ms,
               ws.max_attempts, ws.retry_initial_ms, ws.retry_multiplier, ws.retry_cap_ms,
               wr.max_tokens, wr.max_cost_usd
             FROM workflow_runs wr
             JOIN workflow_steps ws ON ws.run_id = wr.id AND ws.position = 0
             WHERE wr.creation_key = $1 AND wr.environment_id = $2`,
            [input.creationKey, tenant.environmentId],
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
          max_open_runs: number | null;
          max_tokens_per_day: string | null;
        }>(
          `SELECT v.definition_json, e.max_open_runs, e.max_tokens_per_day
           FROM workflow_versions v JOIN environments e ON e.id = v.environment_id
           WHERE v.id = $1 AND v.environment_id = $2`,
          [input.workflowVersionId, tenant.environmentId],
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
        const maxTokensPerDay = versionRow.max_tokens_per_day === null ? limits.maxTokensPerDay : Number(versionRow.max_tokens_per_day);
        if (maxTokensPerDay !== undefined && definition.steps.some((step) => step.kind === "AGENT") &&
          await tokensUsedToday(transaction, tenant.environmentId) >= maxTokensPerDay) {
          throw new QuotaExceededError(`This environment has used its ${maxTokensPerDay} tokens for today (UTC)`);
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
              max_tokens, max_cost_usd, price_table_json, started_by)
           VALUES ($1, $2, $3, $4::jsonb, $5, 'OPEN', now() + ($6 * interval '1 millisecond'),
             $7, $8, $9::jsonb, $10)`,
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
            input.startedBy,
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
        const run = await loadRun(transaction, runId);
        const maxOpenRuns = versionRow.max_open_runs ?? limits.maxOpenRuns;
        if (maxOpenRuns !== undefined) {
          // Serializes creation per environment, so concurrent requests cannot all take the last free place.
          // It comes last, because the environment's other creations wait from here to the commit. The count
          // includes this run, which a refusal rolls back.
          await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`run-quota:${tenant.environmentId}`]);
          const open = await transaction.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM workflow_runs WHERE lifecycle = 'OPEN' AND environment_id = $1",
            [tenant.environmentId],
          );
          if (open.rows[0]!.count > maxOpenRuns) {
            throw new QuotaExceededError(`This environment already has ${maxOpenRuns} open runs, the most allowed`);
          }
        }
        return run;
      });
    } finally {
      span.end();
    }
  });
}

/**
 * When the run would time out. The deadline does not run while an approval is pending; the wait
 * is added to deadline_at when the approval is decided, and until then only here.
 */
function deadlineAtSql(runAlias: string): string {
  return `(${runAlias}.deadline_at + COALESCE((SELECT now() - pending.created_at FROM approvals pending
    WHERE pending.run_id = ${runAlias}.id AND pending.status = 'PENDING'
    ORDER BY pending.created_at DESC LIMIT 1), interval '0'))`;
}

export interface ListRunsOptions {
  limit?: number;
  offset?: number;
  /** Continue after the last run of an earlier page: that page's `nextCursor`. */
  cursor?: string;
  /** Public statuses to include (as returned in `publicStatus`); empty or absent means all. */
  statuses?: readonly string[];
  workflowId?: string;
  /** Inclusive lower and exclusive upper bound on creation time. */
  createdFrom?: Date;
  createdTo?: Date;
}

/** Counting stops here, so listing a tenant's runs does not cost more as its history grows. */
const maxCountedRuns = 10_000;

const terminalLifecycles = ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT", "BUDGET_EXCEEDED"];

/** SQL mirror of derivePublicStatus for OPEN runs, so the runs list can be filtered in the database. */
const openStatusSql = `CASE
  WHEN wr.control IN ('PAUSED', 'PAUSE_REQUESTED', 'CANCEL_REQUESTED') THEN wr.control
  WHEN wr.wait_reason = 'RECONCILIATION' THEN 'NEEDS_ATTENTION'
  WHEN wr.wait_reason = 'APPROVAL' THEN 'WAITING_APPROVAL'
  WHEN wr.wait_reason = 'RETRY' THEN 'RETRY_WAIT'
  WHEN EXISTS (SELECT 1 FROM workflow_steps ws WHERE ws.run_id = wr.id AND ws.status = 'RUNNING') THEN 'RUNNING'
  ELSE 'QUEUED' END`;

/**
 * A tenant's runs, newest first. The page is chosen before anything is joined or added up:
 * workflow_runs_listing_idx yields the newest runs of one version in one lifecycle, so the query
 * takes at most a page from each such pair the tenant has and merges them.
 */
export const listRuns = asTenant(async (database, tenant, options: ListRunsOptions = {}) => {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
  const offset = Math.max(options.offset ?? 0, 0);
  const statuses = options.statuses && options.statuses.length > 0 ? options.statuses : null;
  const openStatuses = statuses?.filter((status) => !terminalLifecycles.includes(status));
  const lifecycles = [
    ...terminalLifecycles.filter((lifecycle) => !statuses || statuses.includes(lifecycle)),
    ...(openStatuses && openStatuses.length === 0 ? [] : ["OPEN"]),
  ];

  const parameters: unknown[] = [];
  const bind = (value: unknown) => `$${parameters.push(value)}`;
  const versions = `SELECT wv.id AS version_id, lifecycle
    FROM workflows w JOIN workflow_versions wv ON wv.workflow_id = w.id
    CROSS JOIN unnest(${bind(lifecycles)}::text[]) AS lifecycle
    WHERE w.environment_id = ${bind(tenant.environmentId)}${options.workflowId ? ` AND w.id = ${bind(options.workflowId)}` : ""}`;
  const matches = [
    "wr.workflow_version_id = scope.version_id AND wr.lifecycle = scope.lifecycle",
    ...(options.createdFrom ? [`wr.created_at >= ${bind(options.createdFrom.toISOString())}`] : []),
    ...(options.createdTo ? [`wr.created_at < ${bind(options.createdTo.toISOString())}`] : []),
    ...(openStatuses && openStatuses.length > 0
      ? [`(wr.lifecycle <> 'OPEN' OR ${openStatusSql} = ANY(${bind(openStatuses)}::text[]))`] : []),
  ].join(" AND ");
  const countParameters = [...parameters];
  let afterCursor = "";
  if (options.cursor !== undefined) {
    const [createdAtMicros, id] = options.cursor.split("_");
    afterCursor = ` AND (wr.created_at, wr.id) <
      ('epoch'::timestamptz + ${bind(createdAtMicros)}::bigint * interval '1 microsecond', ${bind(id)}::uuid)`;
  }

  // One row more than asked for tells whether another page follows.
  const page = await database.query(
    `WITH scope AS (${versions}),
     page AS MATERIALIZED (
       SELECT candidate.id FROM scope CROSS JOIN LATERAL (
         SELECT wr.id, wr.created_at FROM workflow_runs wr
         WHERE ${matches}${afterCursor}
         ORDER BY wr.created_at DESC, wr.id DESC LIMIT ${bind(limit + 1 + offset)}
       ) candidate
       ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT ${bind(limit + 1)} OFFSET ${bind(offset)}
     )
     SELECT wr.id, wr.workflow_version_id AS "workflowVersionId",
       w.id AS "workflowId", w.name AS "workflowName", wv.version AS "workflowVersion",
       wr.lifecycle, wr.control, wr.wait_reason AS "waitReason",
       wr.created_at AS "createdAt", wr.finished_at AS "finishedAt",
       ${deadlineAtSql("wr")} AS "deadlineAt", wr.failure_json AS failure,
       wr.max_tokens::float8 AS "maxTokens", wr.max_cost_usd::float8 AS "maxCostUsd",
       step_stats.step_count::integer AS "stepCount",
       step_stats.completed_step_count::integer AS "completedStepCount",
       step_stats.attempt_count::integer AS "attemptCount",
       step_stats.has_running AS "hasRunning",
       usage_stats.input_tokens::integer AS "inputTokens",
       usage_stats.output_tokens::integer AS "outputTokens",
       saved_stats.replay_tokens::integer AS "savedByReplayTokens",
       saved_stats.cache_tokens::integer AS "savedByCacheTokens",
       ${agentProvidersSql("wv")} AS providers,
       (EXTRACT(EPOCH FROM wr.created_at) * 1000000)::bigint AS created_at_micros
     FROM page
     JOIN workflow_runs wr ON wr.id = page.id
     JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     CROSS JOIN LATERAL (
       SELECT count(*) AS step_count,
         count(*) FILTER (WHERE status = 'SUCCEEDED') AS completed_step_count,
         COALESCE(sum(attempt_count), 0) AS attempt_count,
         COALESCE(bool_or(status = 'RUNNING'), false) AS has_running
       FROM workflow_steps WHERE run_id = wr.id
     ) step_stats
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(input_tokens), 0) AS input_tokens,
         COALESCE(sum(output_tokens), 0) AS output_tokens
       FROM usage_records WHERE run_id = wr.id
     ) usage_stats
     -- Tokens not re-billed, split like totalsOf: journal replays vs response-cache hits.
     CROSS JOIN LATERAL (
       SELECT COALESCE(sum(COALESCE(saved_input_tokens, 0) + COALESCE(saved_output_tokens, 0))
           FILTER (WHERE source = 'JOURNAL'), 0) AS replay_tokens,
         COALESCE(sum(COALESCE(saved_input_tokens, 0) + COALESCE(saved_output_tokens, 0))
           FILTER (WHERE source <> 'JOURNAL'), 0) AS cache_tokens
       FROM harness_replays WHERE run_id = wr.id
     ) saved_stats
     ORDER BY wr.created_at DESC, wr.id DESC`,
    parameters,
  );
  const count = await database.query<{ total: number }>(
    `WITH scope AS (${versions})
     SELECT count(*)::integer AS total FROM (
       SELECT 1 FROM scope CROSS JOIN LATERAL (
         SELECT 1 FROM workflow_runs wr WHERE ${matches} LIMIT ${maxCountedRuns + 1}
       ) matched LIMIT ${maxCountedRuns + 1}
     ) counted`,
    countParameters,
  );

  const rows = page.rows as Array<Record<string, unknown> & {
    id: string;
    lifecycle: string;
    control: string;
    waitReason: string;
    hasRunning: boolean;
    created_at_micros: string;
  }>;
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  const total = count.rows[0]?.total ?? 0;
  return {
    runs: rows.slice(0, limit).map(({ hasRunning, created_at_micros: _micros, ...run }) => ({
      ...run,
      publicStatus: derivePublicStatus(run, hasRunning ? [{ status: "RUNNING" }] : []),
    })),
    total: Math.min(total, maxCountedRuns),
    /** True when there are more matching runs than `total` says. */
    totalCapped: total > maxCountedRuns,
    limit,
    offset,
    nextCursor: last ? `${last.created_at_micros}_${last.id}` : null,
  };
});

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

export const getRun = asTenant(async (database, tenant, runId: string) => {
  await assertRunOwned(database, tenant, runId);
  return loadRun(database, runId);
});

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
    startedBy: string | null;
    createdAt: Date;
    finishedAt: Date | null;
    deadlineAt: Date;
    failure: Record<string, unknown> | null;
  }>(
    `SELECT id, workflow_version_id AS "workflowVersionId", lifecycle, control,
       wait_reason AS "waitReason",
       input_json AS input, state_revision AS "stateRevision",
       current_checkpoint_id AS "currentCheckpointId", started_by AS "startedBy", created_at AS "createdAt",
       finished_at AS "finishedAt", ${deadlineAtSql("workflow_runs")} AS "deadlineAt", failure_json AS failure,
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

  const steps = await database.query(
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
  );
  const checkpoint = await database.query(
    `SELECT id, revision, parent_id AS "parentId", cursor, reason,
       snapshot_json AS snapshot, created_at AS "createdAt"
     FROM checkpoints WHERE id = $1`,
    [run.currentCheckpointId],
  );

  const stepRows = steps.rows as Array<{ status: string }>;
  const publicStatus = derivePublicStatus(run, stepRows);
  return { ...run, publicStatus, steps: steps.rows, checkpoint: checkpoint.rows[0] };
}

export const getRunAttempts = asTenant(async (database, tenant, runId: string) => {
  await assertRunOwned(database, tenant, runId);
  const attempts = await database.query(
    `SELECT sa.id, sa.step_id AS "stepId", ws.node_key AS "stepKey",
       ws.position AS "stepPosition", sa.attempt_no AS "attemptNo", sa.epoch,
       sa.worker_id AS "workerId", sa.claimed_by AS "claimedBy", sa.status, sa.started_at AS "startedAt",
       sa.deadline_at AS "deadlineAt", sa.finished_at AS "finishedAt",
       sa.error_class AS "errorClass", sa.retryable, sa.error_json AS error
     FROM step_attempts sa
     JOIN workflow_steps ws ON ws.id = sa.step_id
     WHERE ws.run_id = $1
     ORDER BY ws.position, sa.attempt_no`,
    [runId],
  );
  return attempts.rows;
});

export const getRunHistory = asTenant(async (database, tenant, runId: string) => {
  await assertRunOwned(database, tenant, runId);
  const events = await database.query(
    `SELECT id, sequence, step_id AS "stepId", attempt_id AS "attemptId",
       type, payload_json AS payload, created_at AS "createdAt"
     FROM audit_events WHERE run_id = $1 ORDER BY sequence`,
    [runId],
  );
  return events.rows;
});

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
  // Every worker process has its own id, so rows of processes that ended would pile up.
  await database.query("DELETE FROM worker_heartbeats WHERE last_seen_at < now() - interval '1 day'");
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

export const listWorkflows = asTenant(async (database, tenant) => {
  const workflows = await database.query(
    `SELECT w.id, w.name, w.description, w.created_at AS "createdAt",
       max(wv.version) AS "latestVersion", count(wv.id)::integer AS "versionCount"
     FROM workflows w LEFT JOIN workflow_versions wv ON wv.workflow_id = w.id
     WHERE w.environment_id = $1
     GROUP BY w.id
     ORDER BY w.created_at DESC, w.id DESC`,
    [tenant.environmentId],
  );
  return { workflows: workflows.rows };
});

export const getWorkflow = asTenant(async (database, tenant, workflowId: string) => {
  const workflow = await database.query(
    `SELECT id, name, description, created_at AS "createdAt" FROM workflows WHERE id = $1 AND environment_id = $2`,
    [workflowId, tenant.environmentId],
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
});

export const getRunSources = asTenant(async (database, tenant, runId: string) => {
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
});
