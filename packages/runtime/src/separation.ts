import type { Transaction } from "@agentflow/db";
import type { TenantScope } from "./core.js";

/**
 * Why a principal may not decide the approvals of runs started by `starters`, as a function of the
 * starter; null where they may. Only environments with `separate_approvers` have such a rule, and only
 * the operator sets it, so nobody it restricts can switch it off.
 *
 * An API key stands for everyone who has seen its secret or that of a key it came from: whoever issued
 * it, and whoever held the key it replaced. Two principals with anyone in common count as one person.
 */
export async function decisionBlocks(
  transaction: Transaction, tenant: TenantScope, principalId: string, starters: ReadonlyArray<string | null>,
): Promise<(starter: string | null) => string | null> {
  const separate = (await transaction.query(
    "SELECT 1 FROM environments WHERE id = $1 AND separate_approvers", [tenant.environmentId])).rowCount;
  if (!separate) return () => null;
  const same = await transaction.query<{ starter: string }>(
    `WITH RECURSIVE behind(principal, source) AS (
       SELECT id, id FROM unnest($2::text[] || $3::text) AS id
       UNION
       SELECT behind.principal, origin.id FROM behind
       JOIN api_keys k ON k.id = substr(behind.source, 5) AND behind.source LIKE 'key:%' AND k.environment_id = $1
       CROSS JOIN LATERAL (VALUES (k.created_by), ('key:' || k.rotated_from)) AS origin(id)
       WHERE origin.id IS NOT NULL
     )
     SELECT DISTINCT starter.principal AS starter
     FROM behind starter JOIN behind decider USING (source)
     WHERE decider.principal = $3 AND starter.principal = ANY($2::text[])`,
    [tenant.environmentId, starters.filter((starter) => starter !== null), principalId]);
  const blocked = new Set(same.rows.map((row) => row.starter));
  return (starter) => {
    if (starter === null) {
      return "Approvals here need someone other than whoever started the run, and this run does not record who did. Cancel it and start it again.";
    }
    return blocked.has(starter)
      ? "You started this run, yourself or through an API key, so someone else has to decide. You can still cancel it."
      : null;
  };
}
