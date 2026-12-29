import { type Database, withTransaction } from "@agentflow/db";
import { type ModelPrice, usageCostUsd } from "@agentflow/shared";
import type { ClaimedOperation } from "./claims.js";
import { assertRunOwned, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { terminateRun } from "./failure.js";
import type { HarnessCacheLookup } from "./harness-ops.js";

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
