// API keys, their scopes on every route, and the audit log (AUDIT.md S-08, S-09, S-18).
import { PluginRegistry } from "@agentflow/plugins";
import { researchPlugin } from "@agentflow/research";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { apiRoles, type ApiRole, type ApiScope } from "@agentflow/shared";
import { operations } from "../../packages/shared/src/contract.ts";
import { Queue } from "bullmq";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { ensureAdminUser } from "../../apps/api/src/auth.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `keys-owner-${suffix}`;
const plain = `keys-plain-${suffix}`;

let database: Database, queue: Queue, app: Express, server: Server, baseUrl: string;

/** What each route needs. A route missing here fails the test, so a new one has to be decided on. */
const required: Record<string, ApiScope | "public" | "any caller" | "people"> = {
  "GET /health": "public", "GET /ready": "public", "POST /auth/login": "public", "POST /auth/logout": "public",
  "GET /me": "any caller", "GET /runtime/providers": "any caller", "GET /reference-corpora/cloud-comparison-v1": "any caller",
  "POST /reference-workflows/cloud-comparison": "workflows:write",
  "POST /workflows": "workflows:write", "GET /workflows": "runs:read", "GET /workflows/:id": "runs:read", "POST /workflows/:id/versions": "workflows:write",
  "POST /runs": "runs:write", "GET /runs": "runs:read", "GET /runs/:id": "runs:read", "GET /runs/:id/report.pdf": "runs:read",
  "GET /runs/:id/history": "runs:read", "GET /runs/:id/attempts": "runs:read", "GET /runs/:id/approvals": "runs:read",
  "GET /runs/:id/tool-executions": "runs:read", "GET /runs/:id/harness-operations": "runs:read", "GET /runs/:id/usage": "runs:read",
  "GET /runs/:id/sources": "runs:read", "GET /usage": "runs:read", "GET /limits": "runs:read", "GET /approvals": "runs:read",
  "POST /runs/:id/pause": "runs:write", "POST /runs/:id/resume": "runs:write", "POST /runs/:id/cancel": "runs:write",
  "POST /tool-executions/:id/reconcile": "effects:reconcile", "POST /approvals/:id/decisions": "approvals:decide",
  "GET /api-keys": "keys:manage", "POST /api-keys": "keys:manage", "POST /api-keys/:id/rotate": "keys:manage", "DELETE /api-keys/:id": "keys:manage",
  "GET /webhook-endpoints": "webhooks:manage", "POST /webhook-endpoints": "webhooks:manage", "PATCH /webhook-endpoints/:id": "webhooks:manage",
  "DELETE /webhook-endpoints/:id": "webhooks:manage", "POST /webhook-endpoints/:id/rotate-secret": "webhooks:manage",
  "POST /webhook-endpoints/:id/test": "webhooks:manage", "GET /webhook-endpoints/:id/deliveries": "webhooks:manage",
  "POST /webhook-deliveries/:id/redeliver": "webhooks:manage",
  "GET /audit-log": "audit:read",
  "POST /auth/accept-invitation": "public", "POST /invitations/accept": "people", "GET /organizations": "people",
  "GET /members": "members:manage", "PATCH /members/:id": "members:manage", "DELETE /members/:id": "members:manage",
  "GET /auth/methods": "public", "POST /auth/sign-up": "public", "POST /auth/sign-up/complete": "public",
  "POST /auth/password-reset": "public", "POST /auth/password-reset/complete": "public",
  "POST /auth/oidc/start": "public", "GET /auth/oidc/callback": "public",
  "GET /me/account": "people", "POST /me/password": "people", "POST /me/email": "people", "POST /me/email/confirm": "people",
  "POST /me/provider/connect": "people", "POST /me/provider/disconnect": "people",
  "GET /invitations": "members:manage", "POST /invitations": "members:manage", "DELETE /invitations/:id": "members:manage",
  "GET /v1/openapi.json": "public",
  "POST /step-attempts/claim": "steps:execute", "POST /step-attempts/:id/heartbeat": "steps:execute",
  "POST /step-attempts/:id/complete": "steps:execute", "POST /step-attempts/:id/fail": "steps:execute",
};
// Under /v1 an operation needs what it needs at its older path. One without an older path has to be listed above.
for (const { method, path } of Object.values(operations)) {
  const route = `${method.toUpperCase()} ${path.replace("{id}", ":id")}`;
  const need = required[route];
  if (need) required[route.replace(" ", " /v1")] = need;
}

async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any, headers: response.headers };
}
const issue = async (body: Record<string, unknown>, token = owner) => {
  const issued = await call(token, "POST", "/api-keys", { name: "test", ...body });
  expect(issued.status).toBe(201);
  return issued.body as { key: { id: string; expiresAt: string | null; lastUsedAt: string | null }; token: string };
};
const auditOf = async (action: string, target?: string) =>
  ((await call(owner, "GET", "/audit-log?limit=100")).body.entries as any[]).filter((entry) => entry.action === action && (!target || entry.target === target));

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`api-keys-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  // Tokens equal the ids here, for short tests.
  app = createApp(database, queue, [[owner, ["operator", "reviewer-a"]], [plain, []]].map(([id, roles]) => ({
    id: id as string, roles: roles as string[], tokenHash: createHash("sha256").update(id as string).digest("hex"),
  })), { plugins: new PluginRegistry([researchPlugin]) });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("scopes", () => {
  it("lets each role use exactly the routes its scopes cover", async () => {
    const stack = (app as any).router.stack as Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
    const routes = stack.flatMap(({ route }) => route ? Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`) : []);
    expect([...routes].sort()).toEqual(Object.keys(required).sort());

    const wrong: string[] = [];
    for (const role of Object.keys(apiRoles) as ApiRole[]) {
      const { token } = await issue({ role });
      for (const route of routes) {
        const need = required[route]!;
        if (need === "public") continue;
        const [method, path] = route.split(" ") as [string, string];
        // Nonexistent ids and an empty body: past the scope check these answer 2xx, 400 or 404, never 403.
        const id = path.includes("/api-keys") ? "0".repeat(16) : randomUUID();
        const { status } = await call(token, method, path.replace(":id", id), method === "POST" ? {} : undefined);
        const allowed = need === "any caller" || // "people": never a key
           (apiRoles[role] as readonly string[]).includes(need);
        if (status === 401 || status >= 500 || (status === 403) === allowed) wrong.push(`${role}: ${route} -> ${status}`);
      }
    }
    expect(wrong).toEqual([]);
  }, 30_000); // every route with every role

  it("records a refused request once a minute per caller and route", async () => {
    const { token, key } = await issue({ role: "viewer" });
    for (let index = 0; index < 3; index += 1) expect((await call(token, "POST", "/runs", {})).status).toBe(403);
    const denied = (await auditOf("ACCESS_DENIED", "POST /runs")).filter((entry) => entry.actorId === `key:${key.id}`);
    expect(denied).toMatchObject([{ detail: { required: "runs:write" } }]);
  });

  it("keeps the operator role for reconciling, as before", async () => {
    expect((await call(plain, "POST", `/tool-executions/${randomUUID()}/reconcile`, { resolution: "FAIL_FINAL" })).status).toBe(403);
    expect((await call(owner, "POST", `/tool-executions/${randomUUID()}/reconcile`, { resolution: "FAIL_FINAL" })).status).toBe(404);
  });

  it("refuses to grant, by creating or rotating, more than the caller holds", async () => {
    expect((await call(plain, "POST", "/api-keys", { name: "x", role: "admin" })).status).toBe(403);
    expect((await call(owner, "POST", "/api-keys", { name: "x", role: "reviewer", reviewerRoles: ["reviewer-b"] })).status).toBe(403);
    const { token: manager } = await issue({ scopes: ["keys:manage", "runs:read"] });
    const { key: admin } = await issue({ role: "admin", reviewerRoles: ["reviewer-a"] });
    expect((await call(manager, "POST", "/api-keys", { name: "x", role: "developer" })).status).toBe(403);
    expect((await call(manager, "POST", `/api-keys/${admin.id}/rotate`, {})).status).toBe(403);
    expect((await call(manager, "POST", "/api-keys", { name: "x", role: "viewer" })).status).toBe(201);
  });
});

describe("key lifecycle", () => {
  it("shows the token once, stores only a hash, and acts in its creator's environment", async () => {
    const { token, key } = await issue({ role: "developer" });
    expect(token).toMatch(new RegExp(`^af_default_${key.id}_[a-f0-9]{64}$`));
    const secret = token.split("_").at(-1)!;
    expect((await database.query("SELECT 1 FROM api_keys k WHERE to_jsonb(k)::text LIKE $1", [`%${secret}%`])).rowCount).toBe(0);
    expect((await database.query("SELECT 1 FROM audit_log l WHERE to_jsonb(l)::text LIKE $1", [`%${secret}%`])).rowCount).toBe(0);
    expect(JSON.stringify((await call(owner, "GET", "/api-keys")).body)).not.toContain(secret);

    const workflow = (await call(token, "POST", "/workflows", { name: `by-key-${suffix}` })).body;
    expect((await call(owner, "GET", `/workflows/${workflow.id}`)).status).toBe(200);
    expect((await call(token, "GET", "/me")).body).toMatchObject({ id: `key:${key.id}`, scopes: apiRoles.developer });
    const listed = (await call(owner, "GET", "/api-keys")).body.keys.find((entry: { id: string }) => entry.id === key.id);
    expect(listed.lastUsedAt).not.toBeNull();
  });

  it("refuses a wrong secret, a revoked key at once, and an expired one, and tells the owner", async () => {
    const { token, key } = await issue({ role: "viewer" });
    expect((await call(`${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`, "GET", "/runs")).status).toBe(401);
    expect(await auditOf("API_KEY_REFUSED", `key:${key.id}`)).toEqual([]);
    expect((await call(token, "GET", "/runs")).status).toBe(200);
    expect((await call(owner, "DELETE", `/api-keys/${key.id}`)).status).toBe(200);
    expect((await call(owner, "DELETE", `/api-keys/${key.id}`)).status).toBe(200);
    for (let index = 0; index < 3; index += 1) expect((await call(token, "GET", "/runs")).status).toBe(401);
    expect(await auditOf("API_KEY_REVOKED", `key:${key.id}`)).toHaveLength(1);
    expect(await auditOf("API_KEY_REFUSED", `key:${key.id}`)).toMatchObject([{ detail: { reason: "REVOKED" } }]);

    const expiring = await issue({ role: "viewer", expiresAt: new Date(Date.now() + 60_000).toISOString() });
    await database.query("UPDATE api_keys SET expires_at = now() WHERE id = $1", [expiring.key.id]);
    expect((await call(expiring.token, "GET", "/runs")).status).toBe(401);
    expect((await call(owner, "POST", `/api-keys/${expiring.key.id}/rotate`, {})).status).toBe(409);
    expect((await call(owner, "POST", "/api-keys", { name: "x", role: "viewer", expiresAt: "2020-01-01T00:00:00Z" })).status).toBe(400);
  });

  it("rotates once, with both keys working through the overlap", async () => {
    const first = await issue({ role: "developer" });
    const rotations = await Promise.all([1, 2].map(() => call(owner, "POST", `/api-keys/${first.key.id}/rotate`, {})));
    expect(rotations.map((rotation) => rotation.status).sort()).toEqual([201, 409]);
    const second = rotations.find((rotation) => rotation.status === 201)!.body;
    expect(second.key).toMatchObject({ rotatedFrom: first.key.id, scopes: apiRoles.developer, expiresAt: null });
    for (const token of [first.token, second.token]) expect((await call(token, "GET", "/runs")).status).toBe(200);
    await call(owner, "POST", `/api-keys/${second.key.id}/rotate`, { overlapMs: 0 });
    expect((await call(second.token, "GET", "/runs")).status).toBe(401);
  });

  it("finds a run by its creation key after a rotation", async () => {
    const first = await issue({ role: "developer" });
    const workflow = (await call(first.token, "POST", "/workflows", { name: `rotation-${suffix}` })).body;
    const version = (await call(first.token, "POST", `/workflows/${workflow.id}/versions`, { version: 1 })).body;
    const request = { workflowVersionId: version.id, input: {}, creationKey: `rotation-${suffix}` };
    const run = (await call(first.token, "POST", "/runs", request)).body;
    const second = (await call(owner, "POST", `/api-keys/${first.key.id}/rotate`, {})).body;
    expect((await call(second.token, "POST", "/runs", request)).body.id).toBe(run.id);
  });

  it("decides an approval only with the scope and the step's reviewer role", async () => {
    const workflow = (await call(owner, "POST", "/workflows", { name: `approval-${suffix}` })).body;
    const version = (await call(owner, "POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps: [
      { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer-a", expiresAfterMs: 60_000 },
    ] } })).body;
    const run = (await call(owner, "POST", "/runs", { workflowVersionId: version.id, input: {} })).body;
    const approval = (await call(owner, "GET", `/runs/${run.id}/approvals`)).body.approvals[0];
    const decision = { decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: approval.proposalHash, payloadHash: approval.payloadHash };
    const path = `/approvals/${approval.id}/decisions`;
    expect((await call((await issue({ role: "reviewer" })).token, "POST", path, decision)).status).toBe(403);
    expect((await call((await issue({ role: "viewer", reviewerRoles: ["reviewer-a"] })).token, "POST", path, decision)).status).toBe(403);
    expect((await call((await issue({ role: "reviewer", reviewerRoles: ["reviewer-a"] })).token, "POST", path, decision)).status).toBe(200);
  });

  it("does not let the grant or the tenant of a stored key change", async () => {
    const { key } = await issue({ role: "viewer" });
    await expect(database.query("UPDATE api_keys SET scopes = '{keys:manage}' WHERE id = $1", [key.id])).rejects.toMatchObject({ constraint: "api_key_grant_immutable" });
    await expect(database.query("UPDATE api_keys SET environment_id = gen_random_uuid() WHERE id = $1", [key.id])).rejects.toMatchObject({ constraint: "tenant_immutable" });
  });
});

describe("audit log", () => {
  it("records signing in, failing to, and signing out, without the name of an unknown user", async () => {
    const password = `password-${suffix}`, username = `admin-${suffix}`;
    await ensureAdminUser(database, password, username);
    const typed = `maybe-a-password-${suffix}`;
    expect((await call(null, "POST", "/auth/login", { username, password: "wrong" })).status).toBe(401);
    expect((await call(null, "POST", "/auth/login", { username: typed, password: "wrong" })).status).toBe(401);
    const signedIn = await call(null, "POST", "/auth/login", { username, password });
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    expect((await call(null, "POST", "/auth/logout", undefined, { cookie })).status).toBe(200);
    const recent = (await database.query("SELECT action, actor_id, address, environment_id FROM audit_log ORDER BY id DESC LIMIT 5")).rows.reverse();
    expect(recent.map((entry) => [entry.action, entry.actor_id])).toEqual([
      ["PASSWORD_CHANGED", null], ["SIGN_IN_FAILED", "acceptance-owner"], ["SIGN_IN_FAILED", null],
      ["SIGN_IN", "acceptance-owner"], ["SIGN_OUT", "acceptance-owner"],
    ]);
    expect(recent[2].environment_id).toBeNull();
    expect(recent[3].address).toContain("127.0.0.1");
    expect((await database.query("SELECT 1 FROM audit_log l WHERE to_jsonb(l)::text LIKE $1", [`%${typed}%`])).rowCount).toBe(0);
  });

  it("pages through every entry once, newest first", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: any = (await call(owner, "GET", `/audit-log?limit=7${cursor ? `&cursor=${cursor}` : ""}`)).body;
      seen.push(...page.entries.map((entry: { id: string }) => entry.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.length).toBeGreaterThan(7);
    expect(seen).toEqual([...new Set(seen)].sort((a, b) => Number(b) - Number(a)));
  });

  it("cannot be changed, and neither can a run's events, though a deleted run takes its events along", async () => {
    for (const sql of ["UPDATE audit_log SET actor_id = 'x'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
      await expect(database.query(sql)).rejects.toMatchObject({ constraint: "audit_log_append_only" });
    }
    const run = (await database.query<{ run_id: string }>(
      "SELECT run_id FROM audit_events JOIN organizations o ON o.id = org_id WHERE o.personal_owner_id = $1 AND step_id IS NOT NULL LIMIT 1", [owner])).rows[0]!.run_id;
    for (const sql of ["UPDATE audit_events SET type = 'X' WHERE run_id = $1", "UPDATE audit_events SET step_id = NULL WHERE run_id = $1", "DELETE FROM audit_events WHERE run_id = $1"]) {
      await expect(database.query(sql, [run])).rejects.toMatchObject({ constraint: "audit_events_append_only" });
    }
    await database.query("DELETE FROM workflow_runs WHERE id = $1", [run]);
    expect((await database.query("SELECT 1 FROM audit_events WHERE run_id = $1", [run])).rowCount).toBe(0);
  });
});
