// Login, session, header, readiness and quota behaviour an untrusted client can probe:
// AUDIT.md S-02, S-04, S-07, S-10, S-15 and R-07.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database, type Transaction } from "@agentflow/db";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { ensureAdminUser } from "../../apps/api/src/auth.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
const suffix = randomUUID().slice(0, 8);
const username = `hardening-${suffix}`;
const password = "a-long-test-password";

let database: Database;
let queue: Queue;
const servers: Server[] = [];
type AppOptions = NonNullable<Parameters<typeof createApp>[3]>;

async function serve(options: AppOptions = {}, useQueue = queue) {
  const token = randomUUID();
  const credential = { id: `owner-${token}`, tokenHash: createHash("sha256").update(token).digest("hex"), roles: [] };
  const server = createApp(database, useQueue, [credential], options).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const login = (user: string, pass: string, headers: Record<string, string> = {}) =>
    send("POST", "/auth/login", { username: user, password: pass }, headers);
  const version = async (steps: unknown[]) => {
    const workflow = await (await send("POST", "/workflows", { name: `limits-${randomUUID()}` })).json() as { id: string };
    return (await (await send("POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps } })).json() as { id: string }).id;
  };
  return { base, send, login, version };
}

beforeAll(async () => {
  if (!/(?:_|-)test$/.test(new URL(databaseUrl).pathname)) throw new Error("Refusing to use a non-test database");
  database = createDatabase(databaseUrl);
  await migrate(database);
  await ensureAdminUser(database, password, username);
  queue = new Queue(`api-hardening-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
});

afterAll(async () => {
  for (const server of servers) { server.closeAllConnections(); server.close(); }
  await queue?.close();
  await database?.end();
});

describe("sessions", () => {
  it("stores no usable cookie and signs everyone out when the password changes", async () => {
    const api = await serve();
    const signedIn = await api.login(username, password);
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    const secret = cookie.split("=")[1]!;
    expect((await database.query("SELECT 1 FROM web_sessions WHERE id = $1", [secret])).rowCount).toBe(0);
    const me = async () => (await fetch(`${api.base}/me`, { headers: { cookie } })).status;
    expect(await me()).toBe(200);

    await ensureAdminUser(database, password, username);
    expect(await me()).toBe(200);
    await ensureAdminUser(database, `${password}-changed`, username);
    expect(await me()).toBe(401);
    await ensureAdminUser(database, password, username);
  });
});

// Dozens of deliberately slow password hashes, so these need longer than the default on a busy machine.
describe("login abuse", { timeout: 60_000 }, () => {
  it("keeps answering other requests while many passwords are checked", async () => {
    const api = await serve();
    const logins = Array.from({ length: 40 }, (_, index) => api.login(`nobody-${index}`, "wrong"));
    // The first connections are being served by the time this one is answered.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = performance.now();
    expect((await fetch(`${api.base}/health`)).status).toBe(200);
    const elapsed = performance.now() - started;
    const statuses = (await Promise.all(logins)).map((response) => response.status);
    expect(new Set(statuses)).toEqual(new Set([401]));
    expect(elapsed).toBeLessThan(1_000);
  });

  it("limits one address across usernames, and parallel guesses for one username", async () => {
    const spray = await serve();
    const statuses = [];
    for (let batch = 0; batch < 6; batch += 1) {
      statuses.push(...(await Promise.all(Array.from({ length: 10 }, (_, i) => spray.login(`user-${batch}-${i}`, "wrong")))).map((r) => r.status));
    }
    expect(statuses.filter((status) => status === 401)).toHaveLength(50);
    expect(statuses.filter((status) => status === 429)).toHaveLength(10);

    const guess = await serve();
    const parallel = (await Promise.all(Array.from({ length: 20 }, () => guess.login("one-user", "wrong")))).map((r) => r.status);
    expect(parallel.filter((status) => status === 401)).toHaveLength(5);
  });

  it("ignores X-Forwarded-For unless a proxy is trusted", async () => {
    const attempt = async (options: AppOptions) => {
      const api = await serve({ ...options, loginThrottle: { maxFailures: 1, windowMs: 60_000 } });
      await api.login("someone", "wrong", { "x-forwarded-for": "198.51.100.1" });
      return (await api.login("someone", "wrong", { "x-forwarded-for": "198.51.100.2" })).status;
    };
    expect(await attempt({})).toBe(429);
    expect(await attempt({ trustProxy: 1 })).toBe(401);
  });
});

describe("responses", () => {
  it("carries security headers and a request id, and reads no large body before authentication", async () => {
    const api = await serve();
    const health = await fetch(`${api.base}/health`);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const anonymous = await fetch(`${api.base}/workflows`, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(anonymous.status).toBe(401);
  });

  it("answers 503 with Retry-After, not 500, when PostgreSQL ends a statement", async () => {
    const api = await serve();
    const realConnect = database.connect;
    vi.spyOn(database, "connect").mockImplementation((async (callback?: unknown) => {
      if (callback) return Reflect.apply(realConnect, database, [callback]); // the pool's own query()
      const client = await Reflect.apply(realConnect, database, []) as Transaction;
      const send = client.query;
      vi.spyOn(client, "query").mockImplementation(((...args: unknown[]) => String(args[0]).includes("AS MATERIALIZED")
        ? Promise.reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }))
        : Reflect.apply(send, client, args)) as never);
      return client;
    }) as never);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = await api.send("GET", "/runs");
      expect(answer.status).toBe(503);
      expect(answer.headers.get("retry-after")).toBe("5");
      expect(await answer.json()).toMatchObject({ error: "UNAVAILABLE" });
    } finally {
      vi.restoreAllMocks(); // the pooled connection's as well
    }
  });

  it("reports not ready in bounded time when Redis is unreachable", async () => {
    const dead = new Queue(`dead-${suffix}`, { connection: redisConnection("redis://127.0.0.1:1") });
    dead.on("error", () => {});
    try {
      const api = await serve({ readinessTimeoutMs: 300 }, dead);
      const started = performance.now();
      const ready = await fetch(`${api.base}/ready`);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(ready.status).toBe(503);
      expect(await ready.json()).toMatchObject({ status: "not_ready", database: "ok", queue: "unavailable" });
    } finally {
      void dead.disconnect().catch(() => {}); // never settles while the client is still reconnecting
    }
  });
});

describe("limits per caller", () => {
  const plain = [{ key: "finalize", handler: "finalize" }];
  const agent = (model: string) => [{ key: "think", kind: "AGENT", handler: "agent", provider: "gemini", model, instructions: "Answer.", maxTurns: 1 }];

  it("caps requests per minute", async () => {
    const api = await serve({ requestsPerMinute: 3 });
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push(await api.send("GET", "/me"));
    expect(statuses.map((response) => response.status)).toEqual([200, 200, 200, 429]);
    expect(Number(statuses[3]!.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("caps open runs even when they are created at the same moment", async () => {
    const api = await serve({ runLimits: { maxOpenRuns: 3 } });
    const workflowVersionId = await api.version(plain);
    const all = await Promise.all(Array.from({ length: 10 }, () => api.send("POST", "/runs", { workflowVersionId, input: {} })));
    expect(all.filter((response) => response.status === 201)).toHaveLength(3);
    expect(await all.find((response) => response.status === 429)!.json()).toMatchObject({ error: "QUOTA_EXCEEDED" });
  });

  it("refuses models outside the allowlist and gives every run a token budget", async () => {
    const api = await serve({ runLimits: { allowedModels: ["gemini/cheap"], maxTokens: 500 } });
    const refused = await api.send("POST", "/runs", { workflowVersionId: await api.version(agent("expensive")), input: {} });
    expect(refused.status).toBe(409);
    const workflowVersionId = await api.version(agent("cheap"));
    const create = (extra: object) => api.send("POST", "/runs", { workflowVersionId, input: {}, ...extra });
    expect((await create({ maxTokens: 501 })).status).toBe(429);
    const first = await (await create({ creationKey: "same" })).json() as { id: string };
    const again = await create({ creationKey: "same" });
    expect(again.status).toBe(201);
    expect((await again.json() as { id: string }).id).toBe(first.id);
    const row = await database.query("SELECT max_tokens::integer AS max FROM workflow_runs WHERE id = $1", [first.id]);
    expect(row.rows[0].max).toBe(500);
  });
});
