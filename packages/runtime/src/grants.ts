import { apiRoles, type ApiRole, type ApiScope } from "@agentflow/shared";
import type { Transaction } from "@agentflow/db";
import type { TenantScope } from "./core.js";
import { ForbiddenError } from "./errors.js";

/** What a caller, an API key or an invitation may do in one organisation. */
export interface Grant {
  scopes: readonly ApiScope[];
  /** Roles of approval steps it may decide, given `approvals:decide`. */
  reviewerRoles: readonly string[];
}

export interface MemberRole {
  role: ApiRole;
  reviewerRoles: readonly string[];
}

export const grantOfRole = ({ role, reviewerRoles }: MemberRole): Grant => ({ scopes: apiRoles[role], reviewerRoles });

/** What `grant` allows and `holder` does not. */
export const missingFrom = (holder: Grant, grant: Grant): string[] => [
  ...grant.scopes.filter((scope) => !holder.scopes.includes(scope)),
  ...grant.reviewerRoles.filter((role) => !holder.reviewerRoles.includes(role)).map((role) => `reviewer role ${role}`),
];

/** Nobody hands out more than they hold themselves. */
export function assertCovers(holder: Grant, grant: Grant): void {
  const missing = missingFrom(holder, grant);
  if (missing.length > 0) throw new ForbiddenError(`You do not hold what this would grant: ${missing.join(", ")}`);
}

/**
 * Starts a change to who may do what in an organisation, and returns what the actor may do now.
 * One such change runs at a time. Without that, someone being removed could still issue a key or an
 * invitation that the removal does not see, because `holder` was read when their request began.
 */
export async function lockGrants(transaction: Transaction, tenant: TenantScope, actorId: string, holder: Grant): Promise<Grant> {
  await transaction.query("SELECT pg_advisory_xact_lock(hashtextextended('agentflow-grants:' || $1, 0))", [tenant.orgId]);
  // A statement of its own: its snapshot must be taken after the lock is held.
  const found = (await transaction.query<{ scopes: ApiScope[] | null; role: ApiRole | null; reviewer_roles: string[] | null; owner: boolean }>(
    `SELECT k.scopes, m.role, COALESCE(k.reviewer_roles, m.reviewer_roles) AS reviewer_roles,
       COALESCE(o.personal_owner_id = $2, false) AS owner
     FROM organizations o
     LEFT JOIN memberships m ON m.org_id = o.id AND m.principal_id = $2 AND m.removed_at IS NULL
     LEFT JOIN api_keys k ON k.org_id = o.id AND 'key:' || k.id = $2
       AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
     WHERE o.id = $1`, [tenant.orgId, actorId])).rows[0];
  if (found?.owner) return holder;
  const reviewerRoles = found?.reviewer_roles ?? [];
  if (found?.scopes) return { scopes: found.scopes, reviewerRoles };
  if (found?.role) return grantOfRole({ role: found.role, reviewerRoles });
  throw new ForbiddenError("You no longer have access to this organisation");
}

/** For the scope a route required when the request began: it may have been taken away since. */
export function assertHolds(holder: Grant, scope: ApiScope): void {
  if (!holder.scopes.includes(scope)) throw new ForbiddenError(`This needs ${scope}`);
}
