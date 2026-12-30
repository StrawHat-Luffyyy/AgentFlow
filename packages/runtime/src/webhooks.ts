// Webhook endpoints and their deliveries (ARCHITECTURE.md, Decision 9). The deliveries of events are
// written by triggers (migration 0028); apps/api/src/webhooks.ts sends them.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { one, withTenantTransaction, type Database, type Transaction } from "@agentflow/db";
import type { WebhookEventType } from "@agentflow/shared";
import { recordAudit, type AuditActor } from "./audit-log.js";
import { asTenant, type TenantScope } from "./core.js";
import { ConflictError, NotFoundError } from "./errors.js";
import { assertHolds, lockGrants, type Grant } from "./grants.js";

export const maxWebhookEndpoints = 10;

/**
 * How long to wait after each failure: about 28 hours in all, so that a receiver can be down overnight.
 * After the last one the delivery is dead.
 */
const retryDelaysMs = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 36_000_000];
/** After this long, a claim whose sender never reported back is given to another. Longer than any attempt. */
const claimMs = 60_000;
const perEnvironment = 5;

export interface WebhookEndpoint {
  id: string;
  url: string;
  description: string;
  events: string[];
  enabled: boolean;
  createdBy: string;
  createdAt: Date;
}

const endpointColumns = `id, url, description, events, enabled, created_by AS "createdBy", created_at AS "createdAt"`;

export interface WebhookDelivery {
  id: string;
  endpointId: string;
  eventId: string;
  eventType: string;
  status: string;
  attemptCount: number;
  nextAttemptAt: Date | null;
  lastAttemptAt: Date | null;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: Date;
  deliveredAt: Date | null;
}

const deliveryColumns = `id, endpoint_id AS "endpointId", event_id AS "eventId", event_type AS "eventType", status,
  attempt_count AS "attemptCount", CASE WHEN status = 'PENDING' THEN next_attempt_at END AS "nextAttemptAt",
  last_attempt_at AS "lastAttemptAt", last_status AS "lastStatus", last_error AS "lastError",
  created_at AS "createdAt", delivered_at AS "deliveredAt"`;

/** Derived, so that a copy of the database holds nothing to sign with. The form is that of Standard Webhooks. */
const secretOf = (signingKey: string, endpointId: string, version: number) =>
  `whsec_${createHmac("sha256", signingKey).update(`agentflow-webhook:${endpointId}:${version}`).digest("base64")}`;
const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

function assertEnabled(signingKey: string | undefined): asserts signingKey is string {
  if (!signingKey) throw new ConflictError("Webhooks are off on this installation. The operator turns them on with AGENTFLOW_WEBHOOK_KEY");
}

async function lockEndpoint(transaction: Transaction, tenant: TenantScope, id: string) {
  const found = await transaction.query<{ id: string; url: string; secretVersion: number }>(
    `SELECT id, url, secret_version AS "secretVersion" FROM webhook_endpoints
     WHERE id = $1 AND environment_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, tenant.environmentId]);
  if (!found.rows[0]) throw new NotFoundError("Webhook endpoint not found");
  return found.rows[0];
}

/** An endpoint outlives its creator's access, so changes to one are serialised with changes to access. */
function change<Result>(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: Grant,
  work: (transaction: Transaction) => Promise<Result>,
): Promise<Result> {
  return withTenantTransaction(database, tenant.environmentId, async (transaction) => {
    assertHolds(await lockGrants(transaction, tenant, actor.id, holder), "webhooks:manage");
    return work(transaction);
  });
}

/** For the audit log: the rest of the address may hold a token of the receiver's. */
const hostOf = (url: string) => new URL(url).host;

export interface WebhookInput {
  url: string;
  description: string;
  events: readonly WebhookEventType[];
  enabled: boolean;
}

/** `secret` is returned here and never again. */
export async function createWebhookEndpoint(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: Grant,
  signingKey: string | undefined, input: WebhookInput,
): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
  assertEnabled(signingKey);
  return change(database, tenant, actor, holder, async (transaction) => {
    const { count } = await one<{ count: number }>(
      transaction, "SELECT count(*)::integer AS count FROM webhook_endpoints WHERE environment_id = $1 AND deleted_at IS NULL", [tenant.environmentId]);
    if (count >= maxWebhookEndpoints) throw new ConflictError(`An environment can have ${maxWebhookEndpoints} webhook endpoints`);
    const id = randomUUID();
    const secret = secretOf(signingKey, id, 1);
    const endpoint = await one<WebhookEndpoint>(
      transaction,
      `INSERT INTO webhook_endpoints (id, environment_id, url, description, events, enabled, secret_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${endpointColumns}`,
      [id, tenant.environmentId, input.url, input.description, input.events, input.enabled, hashSecret(secret), actor.id]);
    await recordAudit(transaction, tenant, actor, {
      action: "WEBHOOK_CREATED", target: `webhook:${id}`, detail: { host: hostOf(input.url), events: input.events },
    });
    return { endpoint, secret };
  });
}

export const listWebhookEndpoints = asTenant(async (database, tenant): Promise<WebhookEndpoint[]> => (await database.query<WebhookEndpoint>(
  `SELECT ${endpointColumns} FROM webhook_endpoints WHERE environment_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC, id`,
  [tenant.environmentId])).rows);

export async function changeWebhookEndpoint(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: Grant,
  id: string, input: { [Field in keyof WebhookInput]?: WebhookInput[Field] | undefined },
): Promise<WebhookEndpoint> {
  return change(database, tenant, actor, holder, async (transaction) => {
    await lockEndpoint(transaction, tenant, id);
    const endpoint = await one<WebhookEndpoint>(
      transaction,
      `UPDATE webhook_endpoints SET url = COALESCE($2, url), description = COALESCE($3, description),
         events = COALESCE($4, events), enabled = COALESCE($5, enabled)
       WHERE id = $1 RETURNING ${endpointColumns}`,
      [id, input.url ?? null, input.description ?? null, input.events ?? null, input.enabled ?? null]);
    await recordAudit(transaction, tenant, actor, {
      action: "WEBHOOK_CHANGED", target: `webhook:${id}`,
      detail: { host: hostOf(endpoint.url), events: endpoint.events, enabled: endpoint.enabled },
    });
    return endpoint;
  });
}

/** What was not delivered yet never will be. */
export async function deleteWebhookEndpoint(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: Grant, id: string,
): Promise<void> {
  await change(database, tenant, actor, holder, async (transaction) => {
    const { url } = await lockEndpoint(transaction, tenant, id);
    await transaction.query("UPDATE webhook_endpoints SET deleted_at = now(), enabled = false WHERE id = $1", [id]);
    await recordAudit(transaction, tenant, actor, { action: "WEBHOOK_DELETED", target: `webhook:${id}`, detail: { host: hostOf(url) } });
  });
}

/** For `overlapMs`, deliveries carry a signature of each secret, so a receiver can switch without refusing one. */
export async function rotateWebhookSecret(
  database: Database, tenant: TenantScope, actor: AuditActor & { id: string }, holder: Grant,
  signingKey: string | undefined, id: string, overlapMs: number,
): Promise<{ endpoint: WebhookEndpoint; secret: string }> {
  assertEnabled(signingKey);
  return change(database, tenant, actor, holder, async (transaction) => {
    const version = (await lockEndpoint(transaction, tenant, id)).secretVersion + 1;
    const secret = secretOf(signingKey, id, version);
    const endpoint = await one<WebhookEndpoint>(
      transaction,
      `UPDATE webhook_endpoints SET secret_version = $2, secret_hash = $3,
         previous_secret_until = now() + $4 * interval '1 millisecond'
       WHERE id = $1 RETURNING ${endpointColumns}`, [id, version, hashSecret(secret), overlapMs]);
    await recordAudit(transaction, tenant, actor, { action: "WEBHOOK_SECRET_ROTATED", target: `webhook:${id}`, detail: { overlapMs } });
    return { endpoint, secret };
  });
}

/** Queues an event that says nothing, to try an endpoint with. */
export const testWebhookEndpoint = asTenant(async (database, tenant, id: string): Promise<WebhookDelivery> => {
  await lockEndpoint(database, tenant, id);
  return one<WebhookDelivery>(
    database,
    `INSERT INTO webhook_deliveries (endpoint_id, event_id, event_type, data_json)
     VALUES ($1, gen_random_uuid(), 'webhook.test', '{}') RETURNING ${deliveryColumns}`, [id]);
});

/** Newest first. `cursor` is the previous page's `nextCursor`. */
export const listWebhookDeliveries = asTenant(async (
  database, tenant, endpointId: string, options: { limit: number; cursor?: string | undefined; status?: string | undefined },
) => {
  const endpoint = await database.query(
    "SELECT 1 FROM webhook_endpoints WHERE id = $1 AND environment_id = $2 AND deleted_at IS NULL", [endpointId, tenant.environmentId]);
  if (endpoint.rowCount === 0) throw new NotFoundError("Webhook endpoint not found");
  const { rows } = await database.query<WebhookDelivery & { sequence?: string }>(
    `SELECT ${deliveryColumns}, sequence::text FROM webhook_deliveries
     WHERE endpoint_id = $1 AND environment_id = $2 AND ($3::bigint IS NULL OR webhook_deliveries.sequence < $3)
       AND ($4::text IS NULL OR status = $4)
     ORDER BY webhook_deliveries.sequence DESC LIMIT $5`,
    [endpointId, tenant.environmentId, options.cursor ?? null, options.status ?? null, options.limit + 1]);
  const page = rows.slice(0, options.limit);
  const nextCursor = rows.length > options.limit ? page.at(-1)!.sequence! : null;
  for (const delivery of page) delete delivery.sequence;
  return { deliveries: page as WebhookDelivery[], nextCursor };
});

/**
 * Sends an event again, whatever became of it, with every attempt it had at first. An attempt being made
 * right now may then arrive twice, as any event may.
 */
export const redeliverWebhook = asTenant(async (database, tenant, id: string): Promise<WebhookDelivery> => {
  const queued = await database.query<WebhookDelivery>(
    `UPDATE webhook_deliveries SET status = 'PENDING', failure_count = 0, next_attempt_at = now(), delivered_at = NULL
     WHERE id = $1 AND environment_id = $2
       AND EXISTS (SELECT 1 FROM webhook_endpoints e WHERE e.id = endpoint_id AND e.deleted_at IS NULL)
     RETURNING ${deliveryColumns}`, [id, tenant.environmentId]);
  if (!queued.rows[0]) throw new NotFoundError("Webhook delivery not found");
  return queued.rows[0];
});

export interface ClaimedWebhook {
  id: string;
  environmentId: string;
  attemptCount: number;
  url: string;
  eventId: string;
  eventType: string;
  data: Record<string, unknown>;
  createdAt: Date;
  /** The current one, and until its end the one before. Empty if the operator's key is not the one they were derived from. */
  secrets: string[];
}

/**
 * Takes deliveries that are due, across tenants: a few of each environment in turn, and none of those in
 * `busy`, so that one tenant's slow receiver or backlog holds up nobody else.
 */
export async function claimWebhooks(
  database: Database, signingKey: string, options: { limit: number; busy?: readonly string[] },
): Promise<ClaimedWebhook[]> {
  const claimed = await database.query<Omit<ClaimedWebhook, "secrets"> & {
    endpointId: string; secretVersion: number; secretHash: string; overlap: boolean;
  }>(
    `WITH due AS (
       SELECT d.id, d.next_attempt_at, row_number() OVER (PARTITION BY e.environment_id ORDER BY d.next_attempt_at) AS turn
       FROM webhook_endpoints e CROSS JOIN LATERAL (
         SELECT id, next_attempt_at FROM webhook_deliveries
         WHERE endpoint_id = e.id AND status = 'PENDING' AND next_attempt_at <= now()
         ORDER BY next_attempt_at LIMIT $1
       ) d
       WHERE e.enabled AND e.deleted_at IS NULL AND e.environment_id <> ALL($2::uuid[])
     ), taken AS (
       SELECT d.id FROM webhook_deliveries d JOIN due ON due.id = d.id
       WHERE due.turn <= $1 AND d.status = 'PENDING' AND d.next_attempt_at <= now()
       ORDER BY due.turn, due.next_attempt_at LIMIT $3
       FOR UPDATE OF d SKIP LOCKED
     )
     UPDATE webhook_deliveries d SET attempt_count = d.attempt_count + 1, last_attempt_at = now(),
       next_attempt_at = now() + $4 * interval '1 millisecond'
     FROM taken, webhook_endpoints e WHERE d.id = taken.id AND e.id = d.endpoint_id
     RETURNING d.id, d.environment_id AS "environmentId", d.attempt_count AS "attemptCount", e.url,
       d.event_id AS "eventId", d.event_type AS "eventType", d.data_json AS data, d.created_at AS "createdAt",
       e.id AS "endpointId", e.secret_version AS "secretVersion", e.secret_hash AS "secretHash",
       COALESCE(e.previous_secret_until > now(), false) AS overlap`,
    [perEnvironment, options.busy ?? [], options.limit, claimMs]);
  return claimed.rows.map(({ endpointId, secretVersion, secretHash, overlap, ...delivery }) => {
    const current = secretOf(signingKey, endpointId, secretVersion);
    return {
      ...delivery,
      secrets: hashSecret(current) !== secretHash ? [] : [current, ...(overlap ? [secretOf(signingKey, endpointId, secretVersion - 1)] : [])],
    };
  });
}

export interface WebhookOutcome {
  /** What the receiver answered, if it did. */
  status?: number;
  /** Why it failed. Absent: it was delivered. */
  error?: string;
}

/** Records an attempt. False if the claim was lost, because the attempt took too long or someone asked for another. */
export async function settleWebhook(database: Database, claim: Pick<ClaimedWebhook, "id" | "attemptCount">, outcome: WebhookOutcome): Promise<boolean> {
  const settled = outcome.error === undefined
    ? await database.query(
      `UPDATE webhook_deliveries SET status = 'SUCCEEDED', delivered_at = now(), last_status = $3, last_error = NULL
       WHERE id = $1 AND attempt_count = $2 AND status = 'PENDING'`, [claim.id, claim.attemptCount, outcome.status ?? null])
    // Up to a tenth later, so that what failed together does not return together.
    : await database.query(
      `UPDATE webhook_deliveries SET failure_count = failure_count + 1, last_status = $3, last_error = $4,
         status = CASE WHEN failure_count >= cardinality($5::integer[]) THEN 'DEAD' ELSE 'PENDING' END,
         next_attempt_at = now() + COALESCE(($5::integer[])[failure_count + 1], 0) * (1 + random() / 10) * interval '1 millisecond'
       WHERE id = $1 AND attempt_count = $2 AND status = 'PENDING'`,
      [claim.id, claim.attemptCount, outcome.status ?? null, outcome.error, retryDelaysMs]);
  return settled.rowCount === 1;
}
