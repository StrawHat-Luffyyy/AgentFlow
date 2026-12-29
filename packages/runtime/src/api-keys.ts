import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { one, withTenantTransaction, type Database } from "@agentflow/db";
import type { ApiScope } from "@agentflow/shared";
import { recordAudit, type AuditActor } from "./audit-log.js";
import { asTenant, type Queryable, type TenantScope } from "./core.js";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";

/** `af_<environment>_<id>_<secret>`: recognisable to secret scanners, and the id is not secret. */
const tokenPattern = /^af_[a-z0-9-]+_([a-f0-9]{16})_([a-f0-9]{64})$/;
export const isApiKeyToken = (token: string): boolean => token.startsWith("af_");

/** The secret has 256 random bits, so a fast hash is enough. */
const hashSecret = (secret: string) => createHash("sha256").update(secret).digest();

export interface ApiKeyGrant {
  scopes: readonly ApiScope[];
  /** Roles of approval steps it may decide, given `approvals:decide`. */
  reviewerRoles: readonly string[];
}

export interface ApiKey {
  id: string;
  name: string;
  scopes: ApiScope[];
  reviewerRoles: string[];
  createdBy: string;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  rotatedFrom: string | null;
}

const columns = `id, name, scopes, reviewer_roles AS "reviewerRoles", created_by AS "createdBy", created_at AS "createdAt",
  expires_at AS "expiresAt", last_used_at AS "lastUsedAt", revoked_at AS "revokedAt", rotated_from AS "rotatedFrom"`;

/** Nobody hands out, by creating or rotating a key, more than they hold themselves. */
function assertCovers(holder: ApiKeyGrant, grant: ApiKeyGrant): void {
  const missing = [
    ...grant.scopes.filter((scope) => !holder.scopes.includes(scope)),
    ...grant.reviewerRoles.filter((role) => !holder.reviewerRoles.includes(role)).map((role) => `reviewer role ${role}`),
  ];
  if (missing.length > 0) throw new ForbiddenError(`You do not hold what this key would grant: ${missing.join(", ")}`);
}

async function insertKey(
  database: Queryable, tenant: TenantScope, createdBy: string,
  input: ApiKeyGrant & { name: string; expiresAt: Date | null; rotatedFrom?: string },
): Promise<{ key: ApiKey; token: string }> {
  const environment = await one<{ name: string }>(database, "SELECT name FROM environments WHERE id = $1", [tenant.environmentId]);
  const id = randomBytes(8).toString("hex");
  const secret = randomBytes(32).toString("hex");
  const key = await one<ApiKey>(
    database,
    `INSERT INTO api_keys (id, environment_id, name, secret_hash, scopes, reviewer_roles, created_by, expires_at, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${columns}`,
    [id, tenant.environmentId, input.name, hashSecret(secret).toString("hex"), [...input.scopes], [...input.reviewerRoles],
      createdBy, input.expiresAt, input.rotatedFrom ?? null],
  );
  const label = environment.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  return { key, token: `af_${label}_${id}_${secret}` };
}

/** Issues a key. `token` is returned here and never again. */
export async function createApiKey(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: ApiKeyGrant,
  input: ApiKeyGrant & { name: string; expiresAt: Date | null },
) {
  assertCovers(holder, input);
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const issued = await insertKey(transaction, tenant, actor.id, input);
    await recordAudit(transaction, tenant, actor, {
      action: "API_KEY_CREATED", target: `key:${issued.key.id}`,
      detail: { name: input.name, scopes: input.scopes, reviewerRoles: input.reviewerRoles, expiresAt: input.expiresAt },
    });
    return issued;
  });
}

export const listApiKeys = asTenant(async (database, tenant): Promise<ApiKey[]> => {
  return (await database.query<ApiKey>(
    `SELECT ${columns} FROM api_keys WHERE environment_id = $1 ORDER BY created_at DESC, id`, [tenant.environmentId],
  )).rows;
});

/**
 * Replaces a key with one that grants the same for as long again. The old one keeps working for
 * `overlapMs`, so that its users can switch without an interruption.
 */
export async function rotateApiKey(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: ApiKeyGrant,
  keyId: string, overlapMs: number,
) {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const found = await transaction.query<ApiKey & { usable: boolean; replaced: boolean }>(
      `SELECT ${columns}, revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) AS usable,
         EXISTS (SELECT 1 FROM api_keys newer WHERE newer.rotated_from = api_keys.id) AS replaced
       FROM api_keys WHERE id = $1 AND environment_id = $2 FOR UPDATE`, [keyId, tenant.environmentId]);
    const old = found.rows[0];
    if (!old) throw new NotFoundError("API key not found");
    if (!old.usable) throw new ConflictError("A revoked or expired key cannot be rotated; create a new one");
    if (old.replaced) throw new ConflictError("This key was already rotated");
    assertCovers(holder, old);
    const expiresAt = old.expiresAt === null ? null : new Date(Date.now() + old.expiresAt.getTime() - old.createdAt.getTime());
    const issued = await insertKey(transaction, tenant, actor.id, { ...old, expiresAt, rotatedFrom: old.id });
    await transaction.query(
      "UPDATE api_keys SET expires_at = LEAST(expires_at, now() + $2 * interval '1 millisecond') WHERE id = $1", [old.id, overlapMs]);
    await recordAudit(transaction, tenant, actor, {
      action: "API_KEY_ROTATED", target: `key:${old.id}`, detail: { replacedBy: `key:${issued.key.id}`, overlapMs },
    });
    return issued;
  });
}

/** Takes effect on the next request. Keys that this one created stay valid. Revoking twice changes nothing. */
export async function revokeApiKey(database: Database, tenant: TenantScope, actor: AuditActor, keyId: string): Promise<ApiKey> {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    const revoked = await transaction.query<ApiKey>(
      `UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND environment_id = $2 AND revoked_at IS NULL RETURNING ${columns}`,
      [keyId, tenant.environmentId]);
    if (revoked.rows[0]) {
      await recordAudit(transaction, tenant, actor, { action: "API_KEY_REVOKED", target: `key:${keyId}` });
      return revoked.rows[0];
    }
    const existing = await transaction.query<ApiKey>(
      `SELECT ${columns} FROM api_keys WHERE id = $1 AND environment_id = $2`, [keyId, tenant.environmentId]);
    if (!existing.rows[0]) throw new NotFoundError("API key not found");
    return existing.rows[0];
  });
}

export type ApiKeyCheck =
  | { outcome: "accepted"; id: string; tenant: TenantScope; grant: ApiKeyGrant }
  /** The secret is right, but the key no longer works: worth telling its owner. */
  | { outcome: "refused"; id: string; tenant: TenantScope; reason: "REVOKED" | "EXPIRED" }
  | { outcome: "unknown" };

/** Unscoped by nature: this is what establishes the tenant. */
export async function authenticateApiKey(database: Queryable, token: string): Promise<ApiKeyCheck> {
  const [, id, secret] = tokenPattern.exec(token) ?? [];
  if (!id || !secret) return { outcome: "unknown" };
  const row = (await database.query<{
    secret_hash: string; scopes: ApiScope[]; reviewer_roles: string[]; org_id: string; environment_id: string;
    revoked: boolean; expired: boolean; stale: boolean;
  }>(
    `SELECT secret_hash, scopes, reviewer_roles, org_id, environment_id, revoked_at IS NOT NULL AS revoked,
       COALESCE(expires_at <= now(), false) AS expired,
       COALESCE(last_used_at < now() - interval '1 minute', true) AS stale
     FROM api_keys WHERE id = $1`, [id])).rows[0];
  if (!row || !timingSafeEqual(hashSecret(secret), Buffer.from(row.secret_hash, "hex"))) return { outcome: "unknown" };
  const tenant = { orgId: row.org_id, environmentId: row.environment_id };
  if (row.revoked || row.expired) return { outcome: "refused", id, tenant, reason: row.revoked ? "REVOKED" : "EXPIRED" };
  // To the minute, so a busy key does not write on every request.
  if (row.stale) await database.query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [id]);
  return { outcome: "accepted", id, tenant, grant: { scopes: row.scopes, reviewerRoles: row.reviewer_roles } };
}
