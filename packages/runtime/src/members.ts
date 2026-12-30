import { createHash, randomBytes } from "node:crypto";
import { one, withTenantTransaction, withTransaction, type Database, type Transaction } from "@agentflow/db";
import type { ApiRole } from "@agentflow/shared";
import { recordAudit, type AuditActor } from "./audit-log.js";
import { asTenant, personalTenant, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { assertCovers, assertHolds, grantOfRole, lockGrants, missingFrom, type Grant, type MemberRole } from "./grants.js";

type Actor = AuditActor & { id: string };

export interface Member {
  /** Null for the owner, who has no membership to change or remove. */
  id: string | null;
  principalId: string;
  name: string;
  role: ApiRole | "owner";
  reviewerRoles: string[];
  joinedAt: Date;
}

export interface Invitation {
  id: string;
  name: string;
  role: ApiRole;
  reviewerRoles: string[];
  createdBy: string;
  createdAt: Date;
  expiresAt: Date;
}

const memberColumns = `id, principal_id AS "principalId", name, role, reviewer_roles AS "reviewerRoles", created_at AS "joinedAt"`;
const invitationColumns = `id, name, role, reviewer_roles AS "reviewerRoles", created_by AS "createdBy",
  created_at AS "createdAt", expires_at AS "expiresAt"`;
const open = "accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()";

/** The token has 256 random bits, so a fast hash is enough. */
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** Issues an invitation that works once. `token` is returned here and never again. */
export async function createInvitation(
  database: Database, tenant: TenantScope, actor: Actor, holder: Grant,
  input: MemberRole & { name: string; expiresInMs: number },
): Promise<{ invitation: Invitation; token: string }> {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const current = await lockGrants(transaction, tenant, actor.id, holder);
    assertHolds(current, "members:manage");
    assertCovers(current, grantOfRole(input));
    const token = `afi_${randomBytes(32).toString("hex")}`;
    const invitation = await one<Invitation>(transaction,
      `INSERT INTO invitations (org_id, name, token_hash, role, reviewer_roles, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + $7 * interval '1 millisecond') RETURNING ${invitationColumns}`,
      [tenant.orgId, input.name, hashToken(token), input.role, [...input.reviewerRoles], actor.id, input.expiresInMs]);
    await recordAudit(transaction, tenant, actor, {
      action: "MEMBER_INVITED", target: `invitation:${invitation.id}`,
      detail: { name: input.name, role: input.role, reviewerRoles: input.reviewerRoles, expiresAt: invitation.expiresAt },
    });
    return { invitation, token };
  });
}

/** The ones that can still be accepted. */
export const listInvitations = asTenant(async (database, tenant): Promise<Invitation[]> =>
  (await database.query<Invitation>(
    `SELECT ${invitationColumns} FROM invitations WHERE org_id = $1 AND ${open} ORDER BY invitations.created_at DESC, id`,
    [tenant.orgId])).rows);

export async function revokeInvitation(database: Database, tenant: TenantScope, actor: Actor, invitationId: string): Promise<void> {
  await withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const revoked = await transaction.query(
      `UPDATE invitations SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [invitationId, tenant.orgId]);
    if (revoked.rowCount) {
      await recordAudit(transaction, tenant, actor, { action: "INVITATION_REVOKED", target: `invitation:${invitationId}` });
      return;
    }
    const existing = (await transaction.query<{ accepted: boolean }>(
      "SELECT accepted_at IS NOT NULL AS accepted FROM invitations WHERE id = $1 AND org_id = $2", [invitationId, tenant.orgId])).rows[0];
    if (!existing) throw new NotFoundError("Invitation not found");
    if (existing.accepted) throw new ConflictError("This invitation was already accepted; remove the member instead");
  });
}

const unusable = () => new NotFoundError("This invitation does not exist, was used, was revoked or has expired");

/** Whether a token would be accepted now, asked before doing anything expensive for its holder. */
export async function assertInvitationOpen(database: Queryable, token: string): Promise<void> {
  const found = await database.query(`SELECT 1 FROM invitations WHERE token_hash = $1 AND ${open}`, [hashToken(token)]);
  if (found.rowCount === 0) throw unusable();
}

/**
 * Makes a person a member. Unscoped by nature: the token is what establishes the organisation.
 * `prepare` runs in the same transaction, for an account that has to exist first.
 */
export async function acceptInvitation(
  database: Database, token: string, person: Actor & { id: string; name: string },
  prepare?: (transaction: Transaction, tenant: TenantScope) => Promise<void>,
): Promise<{ member: Member; tenant: TenantScope }> {
  return withTransaction(database, async (transaction) => {
    // Takes the row lock, so of two people with one token the second finds it used.
    const accepted = (await transaction.query<MemberRole & { id: string; orgId: string; createdBy: string }>(
      `UPDATE invitations SET accepted_at = now(), accepted_by = $2 WHERE token_hash = $1 AND ${open}
       RETURNING id, org_id AS "orgId", role, reviewer_roles AS "reviewerRoles", created_by AS "createdBy"`,
      [hashToken(token), person.id])).rows[0];
    if (!accepted) throw unusable();
    // An organisation has one environment until environments can be created.
    const tenant = await one<TenantScope>(transaction,
      `SELECT org_id AS "orgId", id AS "environmentId" FROM environments WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`, [accepted.orgId]);
    const owns = await transaction.query("SELECT 1 FROM organizations WHERE id = $1 AND personal_owner_id = $2", [tenant.orgId, person.id]);
    if (owns.rowCount) throw new ConflictError("You own this organisation");
    await prepare?.(transaction, tenant);
    const member = (await transaction.query<Member>(
      `INSERT INTO memberships (org_id, principal_id, name, role, reviewer_roles, invited_by) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (principal_id, org_id) WHERE removed_at IS NULL DO NOTHING RETURNING ${memberColumns}`,
      [tenant.orgId, person.id, person.name, accepted.role, [...accepted.reviewerRoles], accepted.createdBy])).rows[0];
    // Rolls back, so the invitation can still be used by whoever it was meant for.
    if (!member) throw new ConflictError("You are already a member of this organisation");
    await recordAudit(transaction, tenant, person, {
      action: "MEMBER_JOINED", target: person.id, detail: { invitation: accepted.id, name: person.name, role: accepted.role },
    });
    return { member, tenant };
  });
}

/** The owner first, then the members in the order they joined. */
export const listMembers = asTenant(async (database, tenant): Promise<Member[]> => {
  const owner = await database.query<Member>(
    `SELECT NULL AS id, personal_owner_id AS "principalId", personal_owner_id AS name, 'owner' AS role,
       '{}'::text[] AS "reviewerRoles", created_at AS "joinedAt"
     FROM organizations WHERE id = $1 AND personal_owner_id IS NOT NULL`, [tenant.orgId]);
  const members = await database.query<Member>(
    `SELECT ${memberColumns} FROM memberships WHERE org_id = $1 AND removed_at IS NULL ORDER BY memberships.created_at, id`, [tenant.orgId]);
  return [...owner.rows, ...members.rows];
});

async function lockMember(transaction: Transaction, tenant: TenantScope, memberId: string): Promise<Member & MemberRole> {
  const member = (await transaction.query<Member & MemberRole>(
    `SELECT ${memberColumns} FROM memberships WHERE id = $1 AND org_id = $2 AND removed_at IS NULL FOR UPDATE`,
    [memberId, tenant.orgId])).rows[0];
  if (!member) throw new NotFoundError("Member not found");
  return member;
}

/**
 * What a person can still reach after losing access themselves: invitations they left open, which are
 * revoked, and API keys whose secrets they were shown. Includes what their keys created in turn.
 */
async function settleWhatTheyIssued(transaction: Transaction, tenant: TenantScope, principalId: string) {
  const keys = (await transaction.query<{ id: string; name: string; active: boolean }>(
    `WITH RECURSIVE issued AS (
       SELECT id FROM api_keys WHERE org_id = $1 AND created_by = $2
       UNION SELECT k.id FROM api_keys k JOIN issued ON k.created_by = 'key:' || issued.id WHERE k.org_id = $1
     )
     SELECT id, name, revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AS active
     FROM api_keys JOIN issued USING (id) ORDER BY api_keys.created_at, id`, [tenant.orgId, principalId])).rows;
  const revoked = await transaction.query<{ id: string }>(
    `UPDATE invitations SET revoked_at = now()
     WHERE org_id = $1 AND created_by = ANY($2::text[]) AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [tenant.orgId, [principalId, ...keys.map((key) => `key:${key.id}`)]]);
  return {
    invitationsRevoked: revoked.rowCount ?? 0,
    activeKeys: keys.filter((key) => key.active).map(({ id, name }) => ({ id, name })),
  };
}

/**
 * Changes a member's role from their next request on. If it takes something away, the answer names the
 * API keys they created that still work.
 */
export async function changeMember(
  database: Database, tenant: TenantScope, actor: Actor, holder: Grant, memberId: string, input: MemberRole,
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const current = await lockGrants(transaction, tenant, actor.id, holder);
    assertHolds(current, "members:manage");
    assertCovers(current, grantOfRole(input));
    const before = await lockMember(transaction, tenant, memberId);
    const member = await one<Member>(transaction,
      `UPDATE memberships SET role = $3, reviewer_roles = $4 WHERE id = $1 AND org_id = $2 RETURNING ${memberColumns}`,
      [memberId, tenant.orgId, input.role, [...input.reviewerRoles]]);
    const reduced = missingFrom(grantOfRole(input), grantOfRole(before)).length > 0;
    const left = reduced ? await settleWhatTheyIssued(transaction, tenant, before.principalId) : { invitationsRevoked: 0, activeKeys: [] };
    await recordAudit(transaction, tenant, actor, {
      action: "MEMBER_CHANGED", target: before.principalId,
      detail: {
        from: { role: before.role, reviewerRoles: before.reviewerRoles }, to: { role: input.role, reviewerRoles: input.reviewerRoles },
        invitationsRevoked: left.invitationsRevoked,
      },
    });
    return { member, ...left };
  });
}

/**
 * Ends a membership from the next request on. API keys they created may run something that matters, so
 * those keep working unless `revokeKeys` is set; the answer names the ones that do.
 */
export async function removeMember(
  database: Database, tenant: TenantScope, actor: Actor, holder: Grant, memberId: string, options: { revokeKeys: boolean },
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    assertHolds(await lockGrants(transaction, tenant, actor.id, holder), "members:manage");
    const { principalId, name, role } = await lockMember(transaction, tenant, memberId);
    await transaction.query("UPDATE memberships SET removed_at = now() WHERE id = $1 AND org_id = $2", [memberId, tenant.orgId]);
    const { invitationsRevoked, activeKeys } = await settleWhatTheyIssued(transaction, tenant, principalId);
    if (options.revokeKeys) {
      for (const key of activeKeys) {
        await transaction.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND org_id = $2", [key.id, tenant.orgId]);
        await recordAudit(transaction, tenant, actor, { action: "API_KEY_REVOKED", target: `key:${key.id}`, detail: { removedMember: principalId } });
      }
    }
    const left = options.revokeKeys ? { activeKeys: [], keysRevoked: activeKeys.length } : { activeKeys, keysRevoked: 0 };
    await recordAudit(transaction, tenant, actor, {
      action: "MEMBER_REMOVED", target: principalId,
      detail: { name, role, invitationsRevoked, keysRevoked: left.keysRevoked, keysStillActive: left.activeKeys.map((key) => key.id) },
    });
    return { invitationsRevoked, ...left };
  });
}

/** What a person may do in an environment they do not own, or null. Read on every request, so a removal counts at once. */
export async function membershipIn(
  database: Queryable, principalId: string, environmentId: string,
): Promise<{ tenant: TenantScope; grant: Grant } | null> {
  const found = (await database.query<TenantScope & MemberRole>(
    `SELECT e.org_id AS "orgId", e.id AS "environmentId", m.role, m.reviewer_roles AS "reviewerRoles"
     FROM environments e JOIN memberships m ON m.org_id = e.org_id AND m.removed_at IS NULL
     WHERE e.id = $1 AND m.principal_id = $2`, [environmentId, principalId])).rows[0];
  return found ? { tenant: { orgId: found.orgId, environmentId: found.environmentId }, grant: grantOfRole(found) } : null;
}

/** Every organisation a person can act in, their own first. `personal`: whether they have one, which is then created if need be. */
export async function listOrganizations(database: Queryable, principalId: string, options: { personal: boolean }) {
  if (options.personal) await personalTenant(database, principalId);
  return (await database.query<{ id: string; name: string; role: ApiRole | "owner"; environments: Array<{ id: string; name: string }> }>(
    `SELECT o.id, o.name, COALESCE(m.role, 'owner') AS role,
       (SELECT jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name) ORDER BY e.created_at, e.id)
        FROM environments e WHERE e.org_id = o.id) AS environments
     FROM organizations o LEFT JOIN memberships m ON m.org_id = o.id AND m.principal_id = $1 AND m.removed_at IS NULL
     WHERE o.personal_owner_id = $1 OR m.id IS NOT NULL
     ORDER BY o.personal_owner_id IS NOT DISTINCT FROM $1 DESC, m.created_at, o.id`, [principalId])).rows;
}
