import { withTransaction, type Database } from "@agentflow/db";
import { recordAudit } from "./audit-log.js";
import { asTenant, type Queryable } from "./core.js";
import { NotFoundError } from "./errors.js";

/** The installation's defaults, for an environment without a value of its own. Absent means unlimited. */
export interface EnvironmentLimitDefaults {
  maxOpenRuns?: number;
  /** Steps that may run at the same time. */
  maxRunningSteps?: number;
  /** Input and output tokens billed per UTC day. */
  maxTokensPerDay?: number;
}

export type EnvironmentLimits = Record<keyof EnvironmentLimitDefaults, number | null>;

/** Billed input and output tokens of an environment (`$1`) since midnight UTC. */
const tokensTodaySql = `SELECT COALESCE(sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)::text AS tokens
  FROM usage_records WHERE environment_id = $1 AND created_at >= date_trunc('day', now(), 'UTC')`;

export async function tokensUsedToday(database: Queryable, environmentId: string): Promise<number> {
  return Number((await database.query<{ tokens: string }>(tokensTodaySql, [environmentId])).rows[0]!.tokens);
}

const ownLimitsSql = `max_open_runs AS "maxOpenRuns", max_running_steps AS "maxRunningSteps",
  max_tokens_per_day::float8 AS "maxTokensPerDay"`;

/** The limits an environment has of its own; null where the installation's default applies. */
export async function readEnvironmentLimits(database: Queryable, environmentId: string): Promise<EnvironmentLimits> {
  const own = (await database.query<EnvironmentLimits>(`SELECT ${ownLimitsSql} FROM environments WHERE id = $1`, [environmentId])).rows[0];
  if (!own) throw new NotFoundError("Environment not found");
  return own;
}

/** What applies to an environment now, and how much of it is in use. */
export const getEnvironmentLimits = asTenant(async (database, tenant, defaults: EnvironmentLimitDefaults) => {
  const own = await readEnvironmentLimits(database, tenant.environmentId);
  const limits: EnvironmentLimits = {
    maxOpenRuns: own.maxOpenRuns ?? defaults.maxOpenRuns ?? null,
    maxRunningSteps: own.maxRunningSteps ?? defaults.maxRunningSteps ?? null,
    maxTokensPerDay: own.maxTokensPerDay ?? defaults.maxTokensPerDay ?? null,
  };
  const { openRuns, runningSteps } = (await database.query<{ openRuns: number; runningSteps: number }>(
    `SELECT (SELECT count(*)::integer FROM workflow_runs WHERE environment_id = $1 AND lifecycle = 'OPEN') AS "openRuns",
       (SELECT count(*)::integer FROM workflow_steps WHERE environment_id = $1 AND status = 'RUNNING') AS "runningSteps"`,
    [tenant.environmentId])).rows[0]!;
  return { limits, inUse: { openRuns, runningSteps, tokensToday: await tokensUsedToday(database, tenant.environmentId) } };
});

/**
 * Sets limits of one environment; null returns to the installation's default. For the operator of the
 * installation only: no API route may call it, because whoever administers an environment would
 * otherwise set their own limits.
 */
export async function setEnvironmentLimits(database: Database, environmentId: string, changes: Partial<EnvironmentLimits>): Promise<EnvironmentLimits> {
  return withTransaction(database, async (transaction) => {
    const before = (await transaction.query<EnvironmentLimits & { orgId: string }>(
      `SELECT org_id AS "orgId", ${ownLimitsSql} FROM environments WHERE id = $1 FOR UPDATE`, [environmentId])).rows[0];
    if (!before) throw new NotFoundError("Environment not found");
    const { orgId, ...old } = before;
    const next: EnvironmentLimits = { ...old, ...changes };
    await transaction.query(
      "UPDATE environments SET max_open_runs = $2, max_running_steps = $3, max_tokens_per_day = $4 WHERE id = $1",
      [environmentId, next.maxOpenRuns, next.maxRunningSteps, next.maxTokensPerDay]);
    await recordAudit(transaction, { orgId, environmentId }, { id: null }, {
      action: "LIMITS_CHANGED", target: `environment:${environmentId}`, detail: { from: old, to: next },
    });
    return next;
  });
}
