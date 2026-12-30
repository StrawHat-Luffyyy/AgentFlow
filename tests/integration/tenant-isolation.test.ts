// Every registered route, in every path spelling Express might accept, must refuse another
// tenant's ids (AUDIT.md S-01). Routes are read from the app, so a new one is covered or fails here.
// Everything runs twice: as written, and with the tenant predicates cut out of the SQL, when only
// row-level security is left to refuse (S-11).
import { PluginRegistry } from "@agentflow/plugins";
import { researchPlugin } from "@agentflow/research";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { Queue } from "bullmq";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
const suffix = randomUUID().slice(0, 8);
const tokens = { a: `tenant-a-${suffix}`, b: `tenant-b-${suffix}`, c: `tenant-c-${suffix}` };
const roles = ["operator", "research-reviewer"];
const credentials = (["a", "b", "c"] as const).map((key) => ({
  id: `tenant-${key}-${suffix}`,
  tokenHash: createHash("sha256").update(tokens[key]).digest("hex"),
  roles,
}));

let database: Database;
let queue: Queue;
let app: Express;
let server: Server;
let baseUrl: string;
let versionId: string;
let runId: string;
const ids: Record<string, string> = {};

/** What the connections remove from each statement before sending it. */
let removed = { predicates: false, role: false };
let predicatesRemoved = 0;
function sabotage(sql: string): string {
  let result = sql;
  if (removed.predicates) {
    result = result.replace(/(?:\w+\.)?(?:environment|org)_id = (\$\d+)/g, (_match, parameter: string) => {
      predicatesRemoved += 1;
      return `${parameter}::uuid IS NOT NULL`; // still uses the parameter, as PostgreSQL requires
    });
  }
  return removed.role ? result.replace("SET LOCAL ROLE agentflow_tenant;", "") : result;
}

async function call(who: "a" | "b" | "c", method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, text, json: () => JSON.parse(text) };
}

interface RouteLayer { route?: { path: string; methods: Record<string, boolean> } }
function registeredRoutes(): Array<{ method: string; path: string }> {
  const stack = (app as unknown as { router: { stack: RouteLayer[] } }).router.stack;
  return stack.flatMap(({ route }) => route
    ? Object.keys(route.methods).map((method) => ({ method: method.toUpperCase(), path: route.path }))
    : []);
}

/** Valid bodies, so a 400 never hides a missing ownership check. */
function bodyFor(method: string, path: string): unknown {
  if (method === "DELETE") return undefined;
  if (path.endsWith("/versions")) return { version: 77, definition: { steps: [{ key: "x", handler: "finalize" }] } };
  if (path.endsWith("/decisions")) {
    return { decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: ids.proposalHash, payloadHash: ids.payloadHash };
  }
  if (path.endsWith("/members/:id")) return { role: "viewer", reviewerRoles: [] };
  if (path.endsWith("/reconcile")) return { resolution: "FAIL_FINAL" };
  if (path.endsWith("/complete")) return { output: {} };
  if (path.endsWith("/fail")) return { message: "x", retryable: false };
  return undefined;
}

const spellings = (path: string): string[] => {
  const [, first = "", ...rest] = path.split("/");
  const capitalised = `/${first[0]!.toUpperCase()}${first.slice(1)}`;
  const tail = rest.length ? `/${rest.join("/")}` : "";
  return [path, `${path}/`, `${capitalised}${tail}`, `/${first.toUpperCase()}${tail}`, `${capitalised}${tail}/`, `/%${first.charCodeAt(0).toString(16)}${first.slice(1)}${tail}`];
};

beforeAll(async () => {
  if (!/(?:_|-)test$/.test(new URL(databaseUrl).pathname)) throw new Error("Refusing to use a non-test database");
  database = createDatabase(databaseUrl);
  await migrate(database);
  database.on("connect", (client) => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = ((first: unknown, ...rest: unknown[]) =>
      query(typeof first === "string" ? sabotage(first) : first, ...rest)) as typeof client.query;
  });
  // The connection that ran the migrations is not wrapped. Close it, so that every other one is.
  const unwrapped = await database.connect();
  unwrapped.release(true);
  queue = new Queue(`tenant-isolation-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  app = createApp(database, queue, credentials, { plugins: new PluginRegistry([researchPlugin]), webhookKey: "k".repeat(32) });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const workflow = (await call("a", "POST", "/workflows", { name: `isolation-${suffix}` })).json();
  const version = (await call("a", "POST", `/workflows/${workflow.id}/versions`, {
    version: 1,
    definition: { steps: [
      { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "research-reviewer", expiresAfterMs: 60_000 },
      { key: "publish", kind: "TOOL", handler: "publish-report", toolVersion: "1", effectClass: "UNSAFE_WRITE" },
    ] },
  })).json();
  versionId = version.id;
  const run = (await call("a", "POST", "/runs", { workflowVersionId: versionId, input: { marker: "tenant-a-secret" } })).json();
  runId = run.id;
  const approval = (await call("a", "GET", `/runs/${runId}/approvals`)).json().approvals[0];
  Object.assign(ids, { workflows: workflow.id, runs: runId, approvals: approval.id, proposalHash: approval.proposalHash, payloadHash: approval.payloadHash });

  const issued = (await call("a", "POST", "/api-keys", { name: "tenant-a-secret", role: "viewer" })).json();
  ids["api-keys"] = issued.key.id;

  const webhook = (await call("a", "POST", "/webhook-endpoints", { url: "https://hooks.example.com/tenant-a-secret" })).json();
  ids["webhook-endpoints"] = webhook.endpoint.id;
  ids["webhook-deliveries"] = (await call("a", "POST", `/webhook-endpoints/${webhook.endpoint.id}/test`)).json().id;

  const invite = async () => (await call("a", "POST", "/invitations", { name: "tenant-a-secret", role: "viewer" })).json();
  ids.invitations = (await invite()).invitation.id;
  const joined = await call("c", "POST", "/invitations/accept", { token: (await invite()).token });
  ids.members = joined.json().member.id;

  // One remote step claimed, and one ready for whoever may claim it.
  const remote = (await call("a", "POST", `/workflows/${workflow.id}/versions`, {
    version: 2, definition: { steps: [{ key: "work", kind: "REMOTE", handler: "tenant-a-work", effectClass: "UNSAFE_WRITE" }] },
  })).json();
  for (let count = 0; count < 2; count += 1) {
    await call("a", "POST", "/runs", { workflowVersionId: remote.id, input: { marker: "tenant-a-secret" } });
  }
  ids["step-attempts"] = (await call("a", "POST", "/v1/step-attempts/claim", { workerId: "a", handlers: ["tenant-a-work"], leaseMs: 600_000 })).json().step.attemptId;

  // A tool execution awaiting reconciliation, written directly: only a crash produces one.
  const step = run.steps[0].id as string;
  const attempt = randomUUID(), record = randomUUID();
  ids["tool-executions"] = randomUUID();
  await database.query(
    `INSERT INTO step_attempts (id, step_id, attempt_no, epoch, worker_id, status, deadline_at)
     VALUES ($1, $2, 1, 1, 'isolation', 'FAILED', now())`, [attempt, step]);
  await database.query(
    `INSERT INTO idempotency_records (id, run_id, operation_id, scope, tool_namespace, idempotency_key, request_hash, status, receiver_account, retention_until)
     VALUES ($1, $2, $3, 'isolation', 'publish-report', $4, repeat('0', 64), 'UNKNOWN', 'isolation', now() + interval '1 day')`,
    [record, runId, step, `isolation-${suffix}`]);
  await database.query(
    `INSERT INTO tool_executions (id, run_id, step_id, attempt_id, tool_name, tool_version, effect_class, request_hash, idempotency_record_id, invocation_status)
     VALUES ($1, $2, $3, $4, 'publish-report', '1', 'UNSAFE_WRITE', repeat('0', 64), $5, 'UNKNOWN')`,
    [ids["tool-executions"], runId, step, attempt, record]);
});

afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe.each([
  { layer: "both layers", predicates: false },
  { layer: "row-level security alone", predicates: true },
])("tenant isolation with $layer", ({ predicates }) => {
  beforeAll(() => {
    removed = { predicates, role: false };
    predicatesRemoved = 0;
  });
  afterAll(() => {
    removed = { predicates: false, role: false };
    expect(predicatesRemoved > 0).toBe(predicates);
  });

  it("refuses another tenant's ids on every route and path spelling", async () => {
    const byId = registeredRoutes().filter((route) => route.path.includes(":"));
    expect(byId.filter(({ path }) => path.startsWith("/v1/")).length).toBeGreaterThanOrEqual(16);
    expect(byId.filter(({ path }) => !path.startsWith("/v1/")).length).toBeGreaterThanOrEqual(16);
    const leaks: string[] = [];
    for (const { method, path } of byId) {
      const resource = path.replace(/^\/v1/, "").split("/")[1]!;
      const id = ids[resource];
      if (!id) throw new Error(`No tenant-isolation fixture for ${method} ${path}: add one for "${resource}"`);
      for (const url of spellings(path.replace(":id", id))) {
        const response = await call("b", method, url, bodyFor(method, path));
        if (response.status !== 404 || response.text.includes("tenant-a-secret")) leaks.push(`${method} ${url} -> ${response.status}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("refuses to start a run on another tenant's workflow version", async () => {
    for (const url of [...spellings("/runs"), ...spellings("/v1/runs")]) {
      expect([url, (await call("b", "POST", url, { workflowVersionId: versionId, input: {} })).status]).toEqual([url, 404]);
    }
  });

  it("gives a worker no other tenant's steps", async () => {
    for (const path of ["/step-attempts/claim", "/v1/step-attempts/claim"]) {
      const response = await call("b", "POST", path, { workerId: "b", handlers: ["tenant-a-work"] });
      expect([path, response.status, response.json()]).toEqual([path, 200, { step: null }]);
    }
  });

  it("omits another tenant's resources from every list", async () => {
    for (const path of ["/runs", "/workflows", "/approvals", `/approvals?runId=${runId}`, "/api-keys", "/audit-log", "/members", "/invitations", "/organizations", "/webhook-endpoints"].flatMap((path) => [path, `/v1${path}`])) {
      const response = await call("b", "GET", path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(response.text).not.toContain(runId);
      expect(response.text).not.toContain(ids.workflows);
      expect(response.text).not.toContain(ids["api-keys"]);
      expect(response.text).not.toContain(ids["webhook-endpoints"]);
      expect(response.text).not.toContain(ids.members);
      expect(response.text).not.toContain(ids.invitations);
    }
  });

  it("leaves the owner's run untouched and still readable by the owner", async () => {
    const run = (await call("a", "GET", `/runs/${runId}`)).json();
    expect(run).toMatchObject({ lifecycle: "OPEN", control: "RUN", input: { marker: "tenant-a-secret" } });
    expect((await call("a", "GET", `/workflows/${ids.workflows}`)).json().versions).toHaveLength(2);
    expect((await call("a", "POST", `/v1/step-attempts/${ids["step-attempts"]}/heartbeat`, { leaseMs: 600_000 })).status).toBe(200);
    expect((await call("a", "GET", "/webhook-endpoints")).json().endpoints).toMatchObject([{ enabled: true }]);
    expect((await call("a", "GET", "/members")).json().members).toHaveLength(2);
    expect((await call("a", "GET", "/invitations")).json().invitations).toHaveLength(1);
  });
});

// Without this, a sabotage that no longer matched the SQL would leave the suite above passing.
it("leaks once both layers are removed, so the tests above can fail", async () => {
  removed = { predicates: true, role: true };
  try {
    const run = await call("b", "GET", `/runs/${runId}`);
    expect([run.status, run.text.includes("tenant-a-secret")]).toEqual([200, true]);
    expect((await call("b", "GET", "/api-keys")).text).toContain(ids["api-keys"]);
    expect((await call("b", "POST", `/v1/step-attempts/${ids["step-attempts"]}/heartbeat`)).status).toBe(403); // found, but not theirs
    expect((await call("b", "POST", "/v1/step-attempts/claim", { workerId: "b", handlers: ["tenant-a-work"] })).text).toContain("tenant-a-secret");
  } finally {
    removed = { predicates: false, role: false };
  }
});
