// Steps that customers run on their own workers (AUDIT.md D-01; ARCHITECTURE.md, Decision 3).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { claimOperation, repairScheduling } from "../../packages/runtime/src/index.ts";
import { Queue } from "bullmq";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `remote-owner-${suffix}`, other = `remote-other-${suffix}`;

let database: Database, queue: Queue, server: Server, baseUrl: string, worker: string;
const unique = (name: string) => `${name}-${randomUUID().slice(0, 8)}`;

async function call(token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/v1${path}`, {
    method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
async function ok(token: string, method: string, path: string, body?: unknown) {
  const answer = await call(token, method, path, body);
  if (answer.status >= 400) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
const issueWorker = async () => (await ok(owner, "POST", "/api-keys", { name: "worker", role: "worker" })).token as string;

const remote = (handler: string, more: Record<string, unknown> = {}) => ({ key: handler, kind: "REMOTE", handler, effectClass: "PURE", ...more });
async function start(steps: unknown[], more: Record<string, unknown> = {}, as = owner) {
  const workflow = await ok(as, "POST", "/workflows", { name: unique("remote") });
  const version = await ok(as, "POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps } });
  return ok(as, "POST", "/runs", {
    workflowVersionId: version.id, input: { n: 1 }, retryPolicy: { maxAttempts: 3, initialBackoffMs: 0, maxBackoffMs: 0 }, ...more,
  });
}
const claim = async (handler: string, more: Record<string, unknown> = {}, as = worker) =>
  (await ok(as, "POST", "/step-attempts/claim", { workerId: "w", handlers: [handler], ...more })).step;
const settle = (step: { attemptId: string }, how: "heartbeat" | "complete" | "fail", body: unknown, as = worker) =>
  call(as, "POST", `/step-attempts/${step.attemptId}/${how}`, body);
const complete = (step: { attemptId: string }, output: unknown = { done: true }) => settle(step, "complete", { output });
const getRun = (id: string) => ok(owner, "GET", `/runs/${id}`);
const repair = () => repairScheduling(database, 0);
/** What passing time does to a lease or to an attempt's deadline. */
const expireLease = (step: { stepId: string }) => database.query("UPDATE workflow_steps SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [step.stepId]);
const expireAttempt = (step: { attemptId: string }) => database.query("UPDATE step_attempts SET deadline_at = now() - interval '1 second' WHERE id = $1", [step.attemptId]);
const writesOf = async (runId: string) => (await ok(owner, "GET", `/runs/${runId}/tool-executions`)).executions as any[];

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`remote-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  // Tokens equal the ids here, for short tests.
  server = createApp(database, queue, [owner, other].map((id) => ({
    id, roles: ["operator", "reviewer"], tokenHash: createHash("sha256").update(id).digest("hex"),
  })), { requestsPerMinute: 100_000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  worker = await issueWorker();
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("claiming and completing", () => {
  it("runs steps in order, each with the output of the one before, around an approval", async () => {
    const [first, second] = [unique("first"), unique("second")];
    const run = await start([
      remote(first, { timeoutMs: 90_000 }),
      { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer", expiresAfterMs: 60_000 },
      remote(second),
    ]);
    const step = await claim(first, { leaseMs: 20_000 });
    expect(step).toMatchObject({
      runId: run.id, stepId: run.steps[0].id, stepKey: first, handler: first, effectClass: "PURE", input: { n: 1 },
      attemptNo: 1, maxAttempts: 3, leaseMs: 20_000, idempotencyKey: `agentflow:${run.id}:${run.steps[0].id}:0`,
    });
    expect(Date.parse(step.deadlineAt) - Date.now()).toBeGreaterThan(80_000);
    expect(Date.parse(step.leaseExpiresAt) - Date.now()).toBeLessThan(25_000);
    expect(await complete(step, { total: 7 })).toMatchObject({ status: 200, body: { runId: run.id, stepStatus: "SUCCEEDED", nextAttemptAt: null } });

    expect(await claim(second)).toBeNull();
    const { approvals: [approval] } = await ok(owner, "GET", `/runs/${run.id}/approvals`);
    await ok(owner, "POST", `/approvals/${approval.id}/decisions`, {
      decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: approval.proposalHash, payloadHash: approval.payloadHash,
    });
    const last = await claim(second);
    expect(last.input).toMatchObject({ total: 7 });
    await complete(last, { fine: true });
    const done = await getRun(run.id);
    expect(done.publicStatus).toBe("SUCCEEDED");
    expect(done.steps.at(-1).acceptedOutput).toEqual({ fine: true });
    expect((await ok(owner, "GET", `/runs/${run.id}/attempts`)).attempts[0]).toMatchObject({ workerId: "w", claimedBy: expect.stringMatching(/^key:/) });
  });

  it("gives a step to one of the workers that ask at the same moment, and the oldest step first", async () => {
    const handler = unique("race");
    const runs = [];
    for (let index = 0; index < 3; index += 1) runs.push(await start([remote(handler)]));
    const claims = (await Promise.all(Array.from({ length: 12 }, () => claim(handler)))).filter(Boolean);
    expect(new Set(claims.map((step) => step.runId))).toEqual(new Set(runs.map((run) => run.id)));
    expect(claims).toHaveLength(3);

    const [older] = [await start([remote(handler)]), await start([remote(handler)])];
    expect((await claim(handler)).runId).toBe(older.id);
  });

  it("offers a worker only the handlers it names", async () => {
    const handler = unique("named");
    await start([remote(handler)]);
    expect(await claim(`${handler}-x`)).toBeNull();
    expect(await claim(`${handler}-x`, { handlers: ["x", handler] })).not.toBeNull();
  });

  it("puts a remote step in no queue, and lets no worker of AgentFlow take it", async () => {
    const run = await start([remote(unique("ours"))]);
    const step = run.steps[0];
    const deliveries = async () => (await database.query("SELECT 1 FROM outbox WHERE step_id = $1", [step.id])).rowCount;
    expect(await deliveries()).toBe(0);
    await ok(owner, "POST", `/runs/${run.id}/pause`);
    await ok(owner, "POST", `/runs/${run.id}/resume`);
    await repair();
    expect(await deliveries()).toBe(0);
    // A forged message, naming the step correctly.
    const { dispatch_generation: dispatchGeneration } = (await database.query("SELECT dispatch_generation FROM workflow_steps WHERE id = $1", [step.id])).rows[0];
    const job = { runId: run.id, operationId: step.id, workflowVersionId: run.workflowVersionId, dispatchGeneration };
    expect(await claimOperation(database, job, "ours", 15_000)).toBeNull();
    expect(await claim(step.handler)).toMatchObject({ stepId: step.id });
  });

  it("answers a repeated result as before, and refuses a different one", async () => {
    const handler = unique("twice");
    const run = await start([remote(handler), remote(`${handler}-2`)]);
    const step = await claim(handler);
    const answer = await complete(step, { a: 1, b: { c: 2 } });
    expect(await complete(step, { b: { c: 2 }, a: 1 })).toEqual(answer);
    expect((await complete(step, { a: 2 })).status).toBe(409);
    expect((await settle(step, "fail", { message: "x", retryable: true })).status).toBe(409);
    expect((await settle(step, "heartbeat", {})).status).toBe(409);
    expect((await getRun(run.id)).steps).toHaveLength(2);
  });

  it("commits a result once when it arrives twice at the same moment", async () => {
    const handler = unique("both");
    const run = await start([remote(handler), remote(`${handler}-2`)]);
    const step = await claim(handler);
    expect((await Promise.all([complete(step), complete(step), complete(step)])).map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect((await getRun(run.id)).steps).toHaveLength(2);
  });

  it("holds back steps over the environment's limit until there is room", async () => {
    const handler = unique("limit");
    await start([remote(handler)], {}, other);
    await start([remote(handler)], {}, other);
    const { environmentId } = (await ok(other, "GET", "/organizations")).current;
    await database.query("UPDATE environments SET max_running_steps = 1 WHERE id = $1", [environmentId]);
    const first = await claim(handler, {}, other);
    expect(await claim(handler, {}, other)).toBeNull();
    expect((await database.query("SELECT status, attempt_count FROM workflow_steps WHERE handler = $1 AND status = 'READY'", [handler])).rows)
      .toEqual([{ status: "READY", attempt_count: 0 }]);
    await settle(first, "complete", { output: {} }, other);
    expect(await claim(handler, {}, other)).not.toBeNull();
  });
});

describe("losing the claim", () => {
  it("refuses everything a stale worker sends once another has the step", async () => {
    const handler = unique("stale");
    const run = await start([remote(handler)]);
    const stale = await claim(handler);
    await expireLease(stale);
    for (const [how, body] of [["heartbeat", {}], ["complete", { output: {} }], ["fail", { message: "x", retryable: true }]] as const) {
      expect([how, (await settle(stale, how, body)).status]).toEqual([how, 409]);
    }
    await repair();
    await repair();
    // The same worker name, so that only the epoch tells the claims apart.
    const fresh = await claim(handler);
    expect(fresh).toMatchObject({ stepId: stale.stepId, attemptNo: 2, idempotencyKey: stale.idempotencyKey });
    expect((await complete(stale, { from: "stale" })).status).toBe(409);
    expect((await settle(stale, "heartbeat", {})).status).toBe(409);
    expect((await complete(fresh, { from: "fresh" })).status).toBe(200);
    expect((await complete(stale, { from: "fresh" })).status).toBe(409);
    expect((await getRun(run.id)).steps[0].acceptedOutput).toEqual({ from: "fresh" });
  });

  it("keeps a lease alive by heartbeats, but no attempt beyond its deadline", async () => {
    const handler = unique("beat");
    const run = await start([remote(handler)]);
    const step = await claim(handler, { leaseMs: 1_000 });
    const renewed = await settle(step, "heartbeat", { leaseMs: 60_000 });
    expect(renewed).toMatchObject({ status: 200, body: { attemptId: step.attemptId, leaseMs: 60_000 } });
    expect(Date.parse(renewed.body.leaseExpiresAt)).toBeGreaterThan(Date.parse(step.leaseExpiresAt) + 30_000);
    await expireAttempt(step);
    expect((await settle(step, "heartbeat", {})).status).toBe(409);
    await repair();
    expect((await ok(owner, "GET", `/runs/${run.id}/attempts`)).attempts[0]).toMatchObject({ status: "FAILED", errorClass: "TIMEOUT" });
    expect((await complete(step)).status).toBe(409);
  });

  it("commits one result when the worker process is killed in the middle of a step", async () => {
    const run = await start([remote("order-total", { key: "total" })], { input: { items: [{ quantity: 2, unitCents: 150 }] } });
    const launch = (workMs: number) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL("../../examples/remote-worker.mjs", import.meta.url))], {
        env: { ...process.env, AGENTFLOW_URL: baseUrl, AGENTFLOW_TOKEN: worker, LEASE_MS: "1000", POLL_MS: "50", WORK_MS: String(workMs) },
        stdio: ["ignore", "ignore", "inherit"],
      });
      return { child, exited: once(child, "exit") };
    };
    const attempts = async () => (await ok(owner, "GET", `/runs/${run.id}/attempts`)).attempts as any[];
    const first = launch(60_000);
    let second: ReturnType<typeof launch> | undefined;
    try {
      await vi.waitFor(async () => expect(await attempts()).toHaveLength(1), 10_000);
      // Longer than a lease, which its heartbeats keep.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      await repair();
      expect(await attempts()).toMatchObject([{ status: "RUNNING" }]);
      first.child.kill("SIGKILL");
      await first.exited;
      second = launch(0);
      await vi.waitFor(async () => {
        await repair(); // as the scheduler does
        expect((await getRun(run.id)).publicStatus).toBe("SUCCEEDED");
      }, { timeout: 10_000, interval: 100 });
    } finally {
      for (const launched of [first, second]) {
        launched?.child.kill("SIGKILL");
        await launched?.exited;
      }
    }
    expect((await getRun(run.id)).steps[0].acceptedOutput).toEqual({ totalCents: 300 });
    expect(await attempts()).toMatchObject([{ status: "ABANDONED" }, { status: "SUCCEEDED" }]);
  }, 40_000);
});

describe("failing", () => {
  it("retries what the worker calls retryable, no sooner than it asks, until the attempts are used up", async () => {
    const handler = unique("retry");
    const run = await start([remote(handler)], { retryPolicy: { maxAttempts: 2, initialBackoffMs: 0, maxBackoffMs: 0 } });
    const first = await settle(await claim(handler), "fail", { code: "BUSY", message: "try later", retryable: true, retryAfterMs: 60_000 });
    expect(first.body.stepStatus).toBe("RETRY_WAIT");
    expect(Date.parse(first.body.nextAttemptAt) - Date.now()).toBeGreaterThan(50_000);
    await repair();
    expect(await claim(handler)).toBeNull();
    await database.query("UPDATE workflow_steps SET next_attempt_at = now() - interval '1 second' WHERE run_id = $1", [run.id]);
    await repair();
    const second = await claim(handler);
    expect((await settle(second, "fail", { message: "again", retryable: true })).body).toMatchObject({ stepStatus: "FAILED", nextAttemptAt: null });
    expect(await getRun(run.id)).toMatchObject({ lifecycle: "FAILED", failure: { code: "STEP_FAILED", message: "again", exhausted: true } });
  });

  it("ends the run at once for a failure that will not pass", async () => {
    const handler = unique("final");
    const run = await start([remote(handler)]);
    expect((await settle(await claim(handler), "fail", { code: "BAD_INPUT", message: "no", retryable: false })).body.stepStatus).toBe("FAILED");
    expect(await getRun(run.id)).toMatchObject({ lifecycle: "FAILED", failure: { code: "BAD_INPUT" } });
  });
});

describe("external writes", () => {
  it("never repeats an unsafe write whose worker disappeared, and goes on with the receipt an operator gives", async () => {
    const handler = unique("unsafe");
    const run = await start([remote(handler, { effectClass: "UNSAFE_WRITE" }), remote(`${handler}-2`)]);
    const step = await claim(handler);
    expect(await writesOf(run.id)).toMatchObject([{ invocationStatus: "IN_FLIGHT", toolName: handler, idempotencyKey: step.idempotencyKey }]);
    await expireLease(step);
    await repair();
    await repair();
    expect(await claim(handler)).toBeNull();
    expect((await complete(step)).status).toBe(409);
    expect(await getRun(run.id)).toMatchObject({ waitReason: "RECONCILIATION" });
    const [write] = await writesOf(run.id);
    expect(write.invocationStatus).toBe("UNKNOWN");
    await ok(owner, "POST", `/tool-executions/${write.id}/reconcile`, { resolution: "CONFIRM_SUCCEEDED", receiverId: "r-1", receipt: { charged: 5 } });
    expect((await claim(`${handler}-2`)).input).toEqual({ charged: 5 });
  });

  it("takes a failed unsafe write for unknown, unless the worker knows that nothing was sent", async () => {
    const handler = unique("sent");
    const run = await start([remote(handler, { effectClass: "UNSAFE_WRITE" })]);
    const before = await settle(await claim(handler), "fail", { message: "refused", retryable: true, effect: "NONE" });
    expect(before.body.stepStatus).toBe("RETRY_WAIT");
    await repair();
    expect((await settle(await claim(handler), "fail", { message: "timeout", retryable: true })).body.stepStatus).toBe("UNKNOWN");
    expect(await getRun(run.id)).toMatchObject({ waitReason: "RECONCILIATION" });
    expect((await writesOf(run.id)).map((write) => write.invocationStatus)).toEqual(["FAILED", "UNKNOWN"]);

    const final = unique("sent-final");
    const failed = await start([remote(final, { effectClass: "UNSAFE_WRITE" })]);
    await settle(await claim(final), "fail", { message: "no", retryable: false, effect: "NONE" });
    expect((await getRun(failed.id)).lifecycle).toBe("FAILED");
    expect(await writesOf(failed.id)).toMatchObject([{ invocationStatus: "FAILED", idempotencyStatus: "FAILED_FINAL" }]);
  });

  it("repeats an idempotent write under the same key, and keeps its receipt", async () => {
    const handler = unique("safe");
    const run = await start([remote(handler, { effectClass: "RECEIVER_IDEMPOTENT_WRITE" })]);
    const first = await claim(handler);
    await expireLease(first);
    await repair();
    await repair();
    const second = await claim(handler);
    expect((await settle(second, "fail", { message: "timeout", retryable: true })).body.stepStatus).toBe("RETRY_WAIT");
    await repair();
    const third = await claim(handler);
    expect([second.idempotencyKey, third.idempotencyKey]).toEqual([first.idempotencyKey, first.idempotencyKey]);
    await complete(third, { id: "x" });
    expect(await writesOf(run.id)).toMatchObject([
      { invocationStatus: "ABANDONED" }, { invocationStatus: "ABANDONED" },
      { invocationStatus: "SUCCEEDED", idempotencyStatus: "SUCCEEDED", receipt: { id: "x" } },
    ]);
  });
});

describe("run control", () => {
  it("lets a claimed step finish under a pause, and offers nothing of a paused run", async () => {
    const handler = unique("pause");
    const run = await start([remote(handler), remote(`${handler}-2`)]);
    const step = await claim(handler);
    await ok(owner, "POST", `/runs/${run.id}/pause`);
    expect((await settle(step, "heartbeat", {})).status).toBe(200);
    expect((await complete(step)).body.stepStatus).toBe("SUCCEEDED");
    expect(await getRun(run.id)).toMatchObject({ control: "PAUSED" });
    expect(await claim(`${handler}-2`)).toBeNull();
    await ok(owner, "POST", `/runs/${run.id}/resume`);
    expect(await claim(`${handler}-2`)).not.toBeNull();
  });

  it("tells the worker of a cancelled run to stop, and discards its result", async () => {
    const handler = unique("cancel");
    const run = await start([remote(handler), remote(`${handler}-2`)]);
    const step = await claim(handler);
    await ok(owner, "POST", `/runs/${run.id}/cancel`);
    expect((await settle(step, "heartbeat", {})).status).toBe(409);
    expect((await complete(step)).body.stepStatus).toBe("CANCELLED");
    expect(await getRun(run.id)).toMatchObject({ lifecycle: "CANCELLED", steps: [{ status: "CANCELLED" }] });
  });

  it("offers nothing of a run that is out of time", async () => {
    const handler = unique("late");
    const run = await start([remote(handler)]);
    await database.query("UPDATE workflow_runs SET deadline_at = now() - interval '1 second' WHERE id = $1", [run.id]);
    expect(await claim(handler)).toBeNull();
    await repair();
    expect((await getRun(run.id)).lifecycle).toBe("TIMED_OUT");
  });
});

describe("who may do what", () => {
  it("lets only the key that claimed a step settle it", async () => {
    const handler = unique("mine");
    await start([remote(handler)]);
    const step = await claim(handler);
    const colleague = await issueWorker();
    for (const [how, body] of [["heartbeat", {}], ["complete", { output: {} }], ["fail", { message: "x", retryable: false }]] as const) {
      expect([how, (await settle(step, how, body, colleague)).status]).toEqual([how, 403]);
      expect([how, (await settle(step, how, body, other)).status]).toEqual([how, 404]);
      expect([how, (await settle({ attemptId: randomUUID() }, how, body)).status]).toEqual([how, 404]);
    }
    expect((await complete(step)).status).toBe(200);
  });

  it("shows another tenant's worker no steps", async () => {
    const handler = unique("tenant");
    await start([remote(handler)]);
    expect(await claim(handler, {}, other)).toBeNull();
    expect(await claim(handler)).not.toBeNull();
  });

  it("gives a worker's key nothing but the steps, and the steps to no lesser key", async () => {
    expect((await call(worker, "GET", "/runs")).status).toBe(403);
    expect((await call(worker, "POST", "/runs", {})).status).toBe(403);
    const { token } = await ok(owner, "POST", "/api-keys", { name: "dev", role: "developer" });
    expect((await call(token, "POST", "/step-attempts/claim", { workerId: "w", handlers: ["x"] })).status).toBe(403);
  });

  it("stops a revoked key in the middle of a step", async () => {
    const handler = unique("revoked");
    await start([remote(handler)]);
    const { key, token } = await ok(owner, "POST", "/api-keys", { name: "gone", role: "worker" });
    const step = await claim(handler, {}, token);
    await ok(owner, "DELETE", `/api-keys/${key.id}`);
    expect((await settle(step, "complete", { output: {} }, token)).status).toBe(401);
  });

  it("refuses what it could not store or was not told, and keeps the claim", async () => {
    const handler = unique("bad");
    await start([remote(handler)]);
    const step = await claim(handler);
    for (const output of [{ text: "a\u0000b" }, { "\ud800": 1 }, [], "text", undefined]) expect((await complete(step, output ?? null)).status).toBe(400);
    expect((await settle(step, "fail", { message: "x" })).status).toBe(400);
    expect((await complete(step, { text: "\\u0000 written out is fine \u{1f600}" })).status).toBe(200);
    for (const step of [{ effectClass: undefined }, { effectClass: "RECONCILIABLE_WRITE" }, { handler: "" }, { timeoutMs: 0 }]) {
      await expect(start([remote("x", step)])).rejects.toThrow("400");
    }
  });
});
