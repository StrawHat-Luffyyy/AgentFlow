// Webhooks end to end (AUDIT.md D-05): events of real runs, sent to a receiver that checks them with the SDK.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { AgentFlowClient, verifyWebhook, type CreateWebhookEndpointRequest, type WebhookEvent } from "@agentflow/sdk";
import { Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { createWebhookSender } from "../../apps/api/src/webhooks.ts";
import { claimWebhooks, settleWebhook } from "../../packages/runtime/src/index.ts";
import { webhookEventSchema } from "../../packages/shared/src/contract.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const key = "webhook-key-of-at-least-32-characters";
const [owner, other, mute] = [`hook-owner-${suffix}`, `hook-other-${suffix}`, `hook-mute-${suffix}`];

interface Received { body: string; headers: IncomingHttpHeaders }
/** By path, because the sender serves every tenant of the database. */
const received = new Map<string, Received[]>();
/** What the receiver answers on a path: a status, or nothing at all. */
const answers = new Map<string, number | "hang">();

let database: Database, queue: Queue, receiver: Server;
const servers: Server[] = [];
const clients: Record<string, AgentFlowClient> = {};
let client: AgentFlowClient;

async function serve(options: { webhookKey?: string }) {
  const server = createApp(database, queue, [owner, other, mute].map((id) => ({
    id, roles: ["operator", "reviewer"], tokenHash: createHash("sha256").update(id).digest("hex"),
  })), options).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const sender = (options = {}, signingKey = key) => createWebhookSender(database, signingKey, {
  timeoutMs: 500, ...options,
  // The receiver is on this machine and has no certificate.
  outbound: {
    resolve: async () => [{ address: "127.0.0.1", family: 4 }], allows: () => true,
    request: (request, done) => httpRequest({ ...request, protocol: "http:", port: (receiver.address() as AddressInfo).port }, done),
  },
});

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  // Deliveries that other tests left would be sent from here too.
  await database.query("UPDATE webhook_endpoints SET enabled = false");
  queue = new Queue(`webhooks-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  receiver = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const path = request.url!;
    received.set(path, [...(received.get(path) ?? []), { body: Buffer.concat(chunks).toString("utf8"), headers: request.headers }]);
    const answer = answers.get(path) ?? 200;
    if (answer !== "hang") response.writeHead(answer, { location: "https://hooks.example.com/elsewhere" }).end();
  }).listen(0, "127.0.0.1");
  await once(receiver, "listening");
  const baseUrl = await serve({ webhookKey: key });
  for (const id of [owner, other]) clients[id] = new AgentFlowClient({ baseUrl, token: id });
  clients[mute] = new AgentFlowClient({ baseUrl: await serve({}), token: mute });
  client = clients[owner]!;
});
afterEach(async () => {
  await database.query("UPDATE webhook_endpoints SET enabled = false, deleted_at = now() WHERE deleted_at IS NULL");
});
afterAll(async () => {
  for (const server of [...servers, receiver]) {
    server?.closeAllConnections();
    server?.close();
  }
  await queue?.close();
  await database?.end();
});

async function endpoint(input: Partial<CreateWebhookEndpointRequest> = {}, as = client) {
  const path = `/${randomUUID()}`;
  const { endpoint: { id }, secret } = await as.createWebhookEndpoint({ url: `https://hooks.example.com${path}`, ...input });
  return {
    id, secret, path,
    deliveries: async () => (await as.listWebhookDeliveries(id)).deliveries,
    events: (secretToUse = secret) => Promise.all((received.get(path) ?? []).map(async ({ body, headers }) => {
      const event = await verifyWebhook(body, headers, secretToUse);
      expect(webhookEventSchema.strict().parse(event)).toEqual(event);
      return event;
    })),
  };
}
async function version(steps: object[], as = client) {
  const { id } = await as.createWorkflow({ name: `hooks-${randomUUID()}` });
  return (await as.createWorkflowVersion(id, { definition: { steps: steps as never } })).id;
}
const start = async (steps: object[], as = client) => as.createRun({ workflowVersionId: await version(steps, as), input: { card: "customer-data" } });
const approval = { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer", expiresAfterMs: 60_000 };
const remote = (effectClass = "PURE") => ({ key: "work", kind: "REMOTE", handler: `hook-${suffix}`, effectClass });
const claim = async () => (await client.claimStep({ workerId: "w", handlers: [`hook-${suffix}`] })).step!;
/** As if the wait before the next attempt were over. */
const skipWait = (id: string) => database.query("UPDATE webhook_deliveries SET next_attempt_at = now() WHERE endpoint_id = $1", [id]);
const types = (events: WebhookEvent[]) => events.map((event) => event.type).sort();

it("tells about every way a run can end or wait for someone, and gives away no data", async () => {
  const hook = await endpoint();
  // Two approvals in a row: the run waits for the same reason twice.
  const approved = await start([approval, { ...approval, key: "again" }]);
  for (let round = 0; round < 2; round += 1) {
    const [pending] = (await client.listPendingApprovals({ runId: approved.id })).approvals;
    await client.decideApproval(pending!.id, {
      decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: pending!.proposalHash, payloadHash: pending!.payloadHash,
    });
  }
  const cancelled = await start([remote()]);
  await client.cancelRun(cancelled.id);
  const failed = await start([remote()]);
  await client.failStep((await claim()).attemptId, { message: "no", retryable: false });
  const unknown = await start([remote("UNSAFE_WRITE")]);
  await client.failStep((await claim()).attemptId, { message: "lost", retryable: true });

  await vi.waitFor(async () => {
    await sender().sendDue();
    expect(received.get(hook.path)).toHaveLength(6);
  });
  const events = await hook.events();
  const of = (id: string) => events.filter((event) => event.data.runId === id);
  expect(types(of(approved.id))).toEqual(["approval.requested", "approval.requested", "run.succeeded"]);
  expect(of(cancelled.id)).toMatchObject([{ type: "run.cancelled" }]);
  expect(of(failed.id)).toMatchObject([{ type: "run.failed", data: { status: "FAILED", workflowId: failed.workflowId, workflowVersionId: failed.workflowVersionId } }]);
  expect(of(unknown.id)).toMatchObject([{ type: "run.needs_attention", data: { status: "NEEDS_ATTENTION" } }]);
  for (const event of of(approved.id).filter(({ type }) => type === "approval.requested")) {
    expect(event.data).toMatchObject({ reviewerRole: "reviewer", status: "WAITING_APPROVAL" });
    expect(Date.parse(event.data.expiresAt!)).toBeGreaterThan(Date.now());
  }
  expect(received.get(hook.path)!.map(({ body }) => body).join()).not.toContain("customer-data");
  expect((await hook.deliveries()).every(({ status, lastStatus, attemptCount }) => status === "SUCCEEDED" && lastStatus === 200 && attemptCount === 1)).toBe(true);
});

it("sends only what was asked for, only to endpoints of the environment, with one id for an event", async () => {
  const [all, some, off, stranger] = [
    await endpoint(), await endpoint({ events: ["run.cancelled"] }), await endpoint({ enabled: false }), await endpoint({}, clients[other]),
  ];
  const run = await start([approval]);
  await client.cancelRun(run.id);
  await vi.waitFor(async () => {
    await sender().sendDue();
    expect(received.get(all.path)).toHaveLength(2);
    expect(received.get(some.path)).toHaveLength(1);
  });
  const [cancelled] = await some.events();
  expect(cancelled!.type).toBe("run.cancelled");
  expect((await all.events()).map((event) => event.id)).toContain(cancelled!.id);
  expect(await off.deliveries()).toEqual([]);
  expect(await stranger.deliveries()).toEqual([]);
});

it("keeps an event only if the change it tells about was committed", async () => {
  const hook = await endpoint();
  const run = await start([remote()]);
  const connection = await database.connect();
  try {
    await connection.query("BEGIN");
    await connection.query("UPDATE workflow_runs SET lifecycle = 'FAILED', finished_at = now() WHERE id = $1", [run.id]);
    expect((await connection.query("SELECT event_type FROM webhook_deliveries WHERE endpoint_id = $1", [hook.id])).rows).toEqual([{ event_type: "run.failed" }]);
    await connection.query("ROLLBACK");
  } finally {
    connection.release();
  }
  expect(await hook.deliveries()).toEqual([]);
});

it("tries again with the same id and a new signature, gives up in the end, and starts over when asked", async () => {
  const hook = await endpoint();
  await client.testWebhookEndpoint(hook.id);
  answers.set(hook.path, 500);
  await sender().sendDue();
  const [first] = await hook.deliveries();
  expect(first).toMatchObject({ status: "PENDING", attemptCount: 1, lastStatus: 500, lastError: "HTTP_500" });
  expect(Date.parse(first!.nextAttemptAt!) - Date.now()).toBeGreaterThan(1_000);
  expect(await sender().sendDue()).toBe(0); // not due yet

  for (let attempt = 2; attempt <= 8; attempt += 1) {
    expect(await hook.deliveries()).toMatchObject([{ status: "PENDING" }]);
    await skipWait(hook.id);
    await sender().sendDue();
  }
  expect(await hook.deliveries()).toMatchObject([{ status: "DEAD", attemptCount: 8, nextAttemptAt: null }]);
  await skipWait(hook.id);
  expect(await sender().sendDue()).toBe(0);

  answers.set(hook.path, 204);
  await client.redeliverWebhook(first!.id);
  await sender().sendDue();
  expect(await hook.deliveries()).toMatchObject([{ status: "SUCCEEDED", attemptCount: 9, lastStatus: 204, lastError: null }]);
  expect(new Set((await hook.events()).map((event) => event.id))).toEqual(new Set([first!.eventId]));
});

it.each([
  ["a redirect, which it does not follow", 302, { lastStatus: 302, lastError: "HTTP_302" }],
  ["no answer", "hang", { lastStatus: null, lastError: "OUTBOUND_TIMEOUT" }],
] as const)("counts as a failure %s", async (_what, answer, expected) => {
  const hook = await endpoint();
  answers.set(hook.path, answer);
  await client.testWebhookEndpoint(hook.id);
  await sender().sendDue();
  expect(await hook.deliveries()).toMatchObject([{ status: "PENDING", ...expected }]);
  expect(received.get("/elsewhere")).toBeUndefined();
});

it("connects to no private address, and does not say what it found", async () => {
  const hook = await endpoint({ url: "https://localtest.example.com/x" });
  await client.testWebhookEndpoint(hook.id);
  await createWebhookSender(database, key, { outbound: { resolve: async () => [{ address: "10.0.0.7", family: 4 }] } }).sendDue();
  expect(await hook.deliveries()).toMatchObject([{ lastError: "DESTINATION_NOT_ALLOWED", lastStatus: null }]);
  for (const url of ["http://hooks.example.com", "https://user:pw@hooks.example.com", "https://hooks.example.com:22", "file:///etc/passwd", "x"]) {
    await expect(client.createWebhookEndpoint({ url })).rejects.toMatchObject({ status: 400 });
  }
});

it("signs with both secrets while one replaces the other", async () => {
  const hook = await endpoint();
  const { secret } = await client.rotateWebhookSecret(hook.id);
  expect(secret).not.toBe(hook.secret);
  await client.testWebhookEndpoint(hook.id);
  await sender().sendDue();
  expect(await hook.events(hook.secret)).toHaveLength(1);
  expect(await hook.events(secret)).toHaveLength(1);

  received.delete(hook.path);
  const last = await client.rotateWebhookSecret(hook.id, { overlapMs: 0 });
  await client.testWebhookEndpoint(hook.id);
  await sender().sendDue();
  expect(await hook.events(last.secret)).toHaveLength(1);
  await expect(hook.events(secret)).rejects.toThrow("No signature fits");
});

it("stores no secret, and sends nothing signed with a key the receiver does not know", async () => {
  const hook = await endpoint();
  const rows = await database.query("SELECT to_jsonb(e)::text AS row FROM webhook_endpoints e WHERE id = $1", [hook.id]);
  expect(rows.rows[0].row).not.toContain(hook.secret.slice(6));
  expect(JSON.stringify(await client.listAuditLog())).not.toContain(hook.path.slice(1));
  await client.testWebhookEndpoint(hook.id);
  await sender({}, "another-key-of-at-least-32-characters").sendDue();
  expect(received.get(hook.path)).toBeUndefined();
  expect(await hook.deliveries()).toMatchObject([{ lastError: "SIGNING_KEY_CHANGED" }]);
});

it("does not let a slow receiver hold up another tenant", async () => {
  const slow = await endpoint(), quick = await endpoint({}, clients[other]);
  answers.set(slow.path, "hang");
  for (let count = 0; count < 12; count += 1) await client.testWebhookEndpoint(slow.id);
  const running = sender({ timeoutMs: 5_000, pollMs: 20, concurrency: 6 });
  running.start();
  try {
    await vi.waitFor(() => expect(received.get(slow.path)).toHaveLength(5));
    await clients[other]!.testWebhookEndpoint(quick.id);
    await vi.waitFor(() => expect(received.get(quick.path)).toHaveLength(1), 1_000);
    expect(received.get(slow.path)).toHaveLength(5);
  } finally {
    receiver.closeAllConnections();
    await running.stop();
  }
});

it("sends a backlog without waiting for the next poll, and each delivery once with several senders", async () => {
  const hook = await endpoint();
  for (let count = 0; count < 23; count += 1) await client.testWebhookEndpoint(hook.id);
  const senders = [sender({ pollMs: 300 }), sender({ pollMs: 300 })];
  for (const each of senders) each.start();
  try {
    await vi.waitFor(async () => expect((await hook.deliveries()).every(({ status }) => status === "SUCCEEDED")).toBe(true), 1_400);
  } finally {
    await Promise.all(senders.map((each) => each.stop()));
  }
  expect(received.get(hook.path)).toHaveLength(23);
});

it("sends again what a sender claimed before it died, and ignores that sender's result", async () => {
  const hook = await endpoint();
  await client.testWebhookEndpoint(hook.id);
  const [lost] = await claimWebhooks(database, key, { limit: 10 });
  expect(await claimWebhooks(database, key, { limit: 10 })).toEqual([]);
  await skipWait(hook.id); // the claim ran out
  await sender().sendDue();
  expect(received.get(hook.path)).toHaveLength(1);
  expect(await settleWebhook(database, lost!, { error: "late" })).toBe(false);
  expect(await hook.deliveries()).toMatchObject([{ status: "SUCCEEDED", attemptCount: 2 }]);
});

it("holds what is pending while an endpoint is off, and drops it when the endpoint is deleted", async () => {
  const hook = await endpoint();
  const delivery = await client.testWebhookEndpoint(hook.id);
  await client.changeWebhookEndpoint(hook.id, { enabled: false });
  expect(await sender().sendDue()).toBe(0);
  await client.changeWebhookEndpoint(hook.id, { enabled: true });
  expect(await sender().sendDue()).toBe(1);
  await client.redeliverWebhook(delivery.id);
  await client.deleteWebhookEndpoint(hook.id);
  expect(await sender().sendDue()).toBe(0);
  await expect(client.redeliverWebhook(delivery.id)).rejects.toMatchObject({ status: 404 });
  await expect(client.listWebhookDeliveries(hook.id)).rejects.toMatchObject({ status: 404 });
});

it("limits endpoints per environment, and is off without the operator's key", async () => {
  const made = await Promise.allSettled(Array.from({ length: 12 }, () => endpoint()));
  expect(made.filter(({ status }) => status === "fulfilled")).toHaveLength(10);
  await expect(clients[mute]!.createWebhookEndpoint({ url: "https://hooks.example.com" })).rejects.toMatchObject({ status: 409 });
});

it("records who changed an endpoint, and pages through deliveries", async () => {
  const hook = await endpoint();
  for (let count = 0; count < 3; count += 1) await client.testWebhookEndpoint(hook.id);
  const first = await client.listWebhookDeliveries(hook.id, { limit: 2 });
  const second = await client.listWebhookDeliveries(hook.id, { limit: 2, cursor: first.nextCursor! });
  expect([first.deliveries.length, second.deliveries.length, second.nextCursor]).toEqual([2, 1, null]);
  await client.rotateWebhookSecret(hook.id);
  await client.changeWebhookEndpoint(hook.id, { description: "x" });
  await client.deleteWebhookEndpoint(hook.id);
  const entries = (await client.listAuditLog({ limit: 100 })).entries.filter((entry) => entry.target === `webhook:${hook.id}`);
  expect(entries.map((entry) => entry.action)).toEqual(["WEBHOOK_DELETED", "WEBHOOK_CHANGED", "WEBHOOK_SECRET_ROTATED", "WEBHOOK_CREATED"]);
});
