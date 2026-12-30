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

/** Everything about an environment that only the operator of the installation sets. */
export interface EnvironmentSettings extends EnvironmentLimits {
  /** Whoever started a run may not decide its approvals. See separation.ts. */
  separateApprovers: boolean;
}

/** Billed input and output tokens of an environment (`$1`) since midnight UTC. */
const tokensTodaySql = `SELECT COALESCE(sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)::text AS tokens
  FROM usage_records WHERE environment_id = $1 AND created_at >= date_trunc('day', now(), 'UTC')`;

export async function tokensUsedToday(database: Queryable, environmentId: string): Promise<number> {
  return Number((await database.query<{ tokens: string }>(tokensTodaySql, [environmentId])).rows[0]!.tokens);
}

const settingsSql = `max_open_runs AS "maxOpenRuns", max_running_steps AS "maxRunningSteps",
  max_tokens_per_day::float8 AS "maxTokensPerDay", separate_approvers AS "separateApprovers"`;

/** What an environment has of its own; a limit is null where the installation's default applies. */
export async function readEnvironmentSettings(database: Queryable, environmentId: string): Promise<EnvironmentSettings> {
  const own = (await database.query<EnvironmentSettings>(`SELECT ${settingsSql} FROM environments WHERE id = $1`, [environmentId])).rows[0];
  if (!own) throw new NotFoundError("Environment not found");
  return own;
}

/** What applies to an environment now, and how much of it is in use. */
export const getEnvironmentLimits = asTenant(async (database, tenant, defaults: EnvironmentLimitDefaults) => {
  const own = await readEnvironmentSettings(database, tenant.environmentId);
  const limits: EnvironmentLimits = {
    maxOpenRuns: own.maxOpenRuns ?? defaults.maxOpenRuns ?? null,
    maxRunningSteps: own.maxRunningSteps ?? defaults.maxRunningSteps ?? null,
    maxTokensPerDay: own.maxTokensPerDay ?? defaults.maxTokensPerDay ?? null,
  };
  const { openRuns, runningSteps } = (await database.query<{ openRuns: number; runningSteps: number }>(
    `SELECT (SELECT count(*)::integer FROM workflow_runs WHERE environment_id = $1 AND lifecycle = 'OPEN') AS "openRuns",
       (SELECT count(*)::integer FROM workflow_steps WHERE environment_id = $1 AND status = 'RUNNING') AS "runningSteps"`,
    [tenant.environmentId])).rows[0]!;
  return { limits, separateApprovers: own.separateApprovers, inUse: { openRuns, runningSteps, tokensToday: await tokensUsedToday(database, tenant.environmentId) } };
});

/**
 * Changes settings of one environment; a limit of null returns to the installation's default. For the
 * operator of the installation only: no API route may call it, because whoever administers an
 * environment would otherwise raise their own limits, or approve their own runs.
 */
export async function setEnvironmentSettings(database: Database, environmentId: string, changes: Partial<EnvironmentSettings>): Promise<EnvironmentSettings> {
  return withTransaction(database, async (transaction) => {
    const before = (await transaction.query<EnvironmentSettings & { orgId: string }>(
      `SELECT org_id AS "orgId", ${settingsSql} FROM environments WHERE id = $1 FOR UPDATE`, [environmentId])).rows[0];
    if (!before) throw new NotFoundError("Environment not found");
    const { orgId, ...old } = before;
    const next: EnvironmentSettings = { ...old, ...changes };
    await transaction.query(
      "UPDATE environments SET max_open_runs = $2, max_running_steps = $3, max_tokens_per_day = $4, separate_approvers = $5 WHERE id = $1",
      [environmentId, next.maxOpenRuns, next.maxRunningSteps, next.maxTokensPerDay, next.separateApprovers]);
    await recordAudit(transaction, { orgId, environmentId }, { id: null }, {
      action: "LIMITS_CHANGED", target: `environment:${environmentId}`, detail: { from: old, to: next },
    });
    return next;
  });
}
