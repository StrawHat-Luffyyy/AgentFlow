import { asTenant, type Queryable, type TenantScope } from "./core.js";

/** Access and administration. What a run did is in `audit_events` instead. */
export type AuditAction =
  | "SIGN_IN" | "SIGN_IN_FAILED" | "SIGN_OUT" | "PASSWORD_CHANGED" | "PASSWORD_RESET_REQUESTED" | "ACCESS_DENIED"
  | "ACCOUNT_CREATED" | "EMAIL_CHANGED" | "IDENTITY_CONNECTED" | "IDENTITY_DISCONNECTED"
  | "MEMBER_INVITED" | "INVITATION_REVOKED" | "MEMBER_JOINED" | "MEMBER_CHANGED" | "MEMBER_REMOVED"
  | "LIMITS_CHANGED"
  | "WEBHOOK_CREATED" | "WEBHOOK_CHANGED" | "WEBHOOK_DELETED" | "WEBHOOK_SECRET_ROTATED"
  | "API_KEY_CREATED" | "API_KEY_ROTATED" | "API_KEY_REVOKED" | "API_KEY_REFUSED";

/** Who did it, and from where. */
export interface AuditActor {
  id: string | null;
  address?: string | undefined;
  requestId?: string | undefined;
}

export interface AuditEntry {
  action: AuditAction;
  target?: string;
  /** Never a secret, a password, or a username that matched nobody (people type passwords there). */
  detail?: Record<string, unknown>;
}

/** Pass the transaction that makes the change, so neither is stored without the other. */
export async function recordAudit(database: Queryable, tenant: TenantScope | null, actor: AuditActor, entry: AuditEntry): Promise<void> {
  await database.query(
    `INSERT INTO audit_log (org_id, environment_id, actor_id, action, target, detail_json, address, request_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
    [tenant?.orgId ?? null, tenant?.environmentId ?? null, actor.id, entry.action, entry.target ?? null,
      JSON.stringify(entry.detail ?? {}), actor.address ?? null, actor.requestId ?? null],
  );
}

/** Newest first. `cursor` is the previous page's `nextCursor`. */
export const listAuditLog = asTenant(async (database, tenant, options: { limit: number; cursor?: string }) => {
  const entries = await database.query<{ id: string }>(
    `SELECT id::text, actor_id AS "actorId", action, target, detail_json AS detail, address,
       request_id AS "requestId", created_at AS "createdAt"
     FROM audit_log WHERE environment_id = $1 AND ($2::bigint IS NULL OR id < $2)
     ORDER BY audit_log.id DESC LIMIT $3`,
    [tenant.environmentId, options.cursor ?? null, options.limit + 1],
  );
  const page = entries.rows.slice(0, options.limit);
  return { entries: page, nextCursor: entries.rows.length > options.limit ? page.at(-1)!.id : null };
});
