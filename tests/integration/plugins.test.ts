// Steps and external writes from installed plugins, on the real claim, journal and fence.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { PermanentOperationError, PluginRegistry, WriteNotSentError, type StepHandler, type WriteHandler } from "@agentflow/plugins";
import { Queue, type Job } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { processOperationJob } from "../../apps/worker/src/worker.ts";
import { repairScheduling, type ExecutionFaultHooks } from "../../packages/runtime/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `plugins-owner-${suffix}`;

const score = vi.fn<StepHandler["execute"]>();
const send = vi.fn<WriteHandler["execute"]>();
const contract = { version: "1", requiresApproval: false, destinations: [], inputSchema: z.object({ amount: z.number() }), execute: send as WriteHandler["execute"] };
const plugins = new PluginRegistry([{
  name: "test", apiVersion: 1,
  steps: [{ name: "score", execute: score }],
  writes: [
    { ...contract, name: "charge", effectClass: "RECEIVER_IDEMPOTENT_WRITE" },
    { ...contract, name: "post-once", effectClass: "UNSAFE_WRITE" },
    { ...contract, name: "pay", effectClass: "RECEIVER_IDEMPOTENT_WRITE", requiresApproval: true },
  ],
}]);
const step = { key: "score", handler: "score" };
const write = (handler: string, effectClass = "RECEIVER_IDEMPOTENT_WRITE") => ({ key: handler, kind: "TOOL", handler, toolVersion: "1", effectClass });
const unsafeWrite = write("post-once", "UNSAFE_WRITE");
const approval = { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer", expiresAfterMs: 60_000 };

let database: Database, queue: Queue, server: Server, baseUrl: string;

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}/v1${path}`, {
    method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}
async function ok(method: string, path: string, body?: unknown) {
  const answer = await call(method, path, body);
  if (answer.status >= 400) throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
async function publish(steps: unknown[]) {
  const workflow = await ok("POST", "/workflows", { name: `plugins-${randomUUID()}` });
  return call("POST", `/workflows/${workflow.id}/versions`, { version: 1, definition: { steps } });
}
async function start(steps: unknown[], input: Record<string, unknown> = { amount: 5 }): Promise<string> {
  const version = await publish(steps);
  expect(version.status).toBe(201);
  return (await ok("POST", "/runs", { workflowVersionId: version.body.id, input, retryPolicy: { maxAttempts: 3, initialBackoffMs: 0, maxBackoffMs: 0 } })).id;
}
/** Delivers the run's ready step to a worker. */
async function work(runId: string, options: { hooks?: ExecutionFaultHooks; installed?: PluginRegistry; attemptMs?: number } = {}) {
  await repairScheduling(database, 0);
  const ready = (await database.query(
    `SELECT ws.id, ws.dispatch_generation, wr.workflow_version_id FROM workflow_steps ws JOIN workflow_runs wr ON wr.id = ws.run_id
     WHERE ws.run_id = $1 AND ws.status = 'READY'`, [runId])).rows[0];
  if (!ready) throw new Error("No step is ready");
  return processOperationJob(database, "plugin-worker", 15_000, {
    data: { runId, operationId: ready.id, workflowVersionId: ready.workflow_version_id, dispatchGeneration: ready.dispatch_generation },
  } as Job, 5_000, options.attemptMs ?? 60_000, undefined, options.hooks, {}, {}, options.installed ?? plugins);
}
const getRun = (id: string) => ok("GET", `/runs/${id}`);
const writesOf = async (id: string) => (await ok("GET", `/runs/${id}/tool-executions`)).executions as any[];
const record = async (id: string) => (await database.query("SELECT status, tool_namespace FROM idempotency_records WHERE run_id = $1", [id])).rows;
const keys = () => send.mock.calls.map(([, context]) => context.idempotencyKey);

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`plugins-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  // The token equals the id here, for short tests.
  server = createApp(database, queue, [{ id: owner, roles: ["operator", "reviewer"], tokenHash: createHash("sha256").update(owner).digest("hex") }],
    { plugins, requestsPerMinute: 100_000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  score.mockReset().mockImplementation(({ input }) => ({ amount: Number(input.amount) * 2 }));
  send.mockReset().mockResolvedValue({ receiverId: "receipt-1", receipt: { accepted: true } });
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("publishing", () => {
  it("refuses a version that names something not installed, and stores nothing", async () => {
    const { status, body } = await publish([{ key: "a", handler: "not-installed" }, write("pay")]);
    expect(status).toBe(400);
    expect(body).toMatchObject({ error: "VALIDATION_ERROR", details: [
      { path: ["definition", "steps", 0, "handler"], message: "No installed plugin has the step handler not-installed" },
      { path: ["definition", "steps", 1, "handler"], message: "pay needs an approval step directly before it" },
    ] });
  });

  it("has no reference workflow without its plugin", async () => {
    const answer = await fetch(`${baseUrl}/reference-workflows/cloud-comparison`, { method: "POST", headers: { authorization: `Bearer ${owner}` } });
    expect(answer.status).toBe(404);
  });
});

describe("step handlers", () => {
  it("run a step, and its output is the next step's input", async () => {
    const runId = await start([step, write("charge")]);
    await work(runId);
    expect(await work(runId)).toMatchObject({ runCompleted: true });
    expect(send.mock.calls[0]![0]).toEqual({ amount: 10 });
    expect((await getRun(runId)).publicStatus).toBe("SUCCEEDED");
  });

  it("are stopped when the attempt is out of time, even if they do not react", async () => {
    score.mockImplementation(() => new Promise(() => undefined));
    const runId = await start([step]);
    expect(await work(runId, { attemptMs: 200 })).toMatchObject({ failure: { code: "ATTEMPT_TIMEOUT", retryable: true }, settlement: { retryScheduled: true } });
  });

  it("fail the run when the worker does not have them", async () => {
    const runId = await start([step]);
    expect(await work(runId, { installed: new PluginRegistry() })).toMatchObject({ failed: true, failure: { retryable: false } });
  });
});

describe("external writes", () => {
  it("are journalled with the receiver's receipt", async () => {
    const runId = await start([write("charge")]);
    await work(runId);
    expect(await writesOf(runId)).toMatchObject([{ toolName: "charge", invocationStatus: "SUCCEEDED", receiverId: "receipt-1" }]);
    expect(await record(runId)).toEqual([{ status: "SUCCEEDED", tool_namespace: "plugin:charge" }]);
  });

  it("are repeated under the same key when idempotent", async () => {
    send.mockRejectedValueOnce(new Error("connection reset"));
    const runId = await start([write("charge")]);
    expect(await work(runId)).toMatchObject({ failure: { code: "RECEIVER_UNAVAILABLE" }, settlement: { retryScheduled: true } });
    expect(await work(runId)).toMatchObject({ runCompleted: true });
    expect(keys()).toHaveLength(2);
    expect(new Set(keys()).size).toBe(1);
  });

  it("stop for a person when an unsafe one may have arrived, and are never sent again", async () => {
    send.mockRejectedValue(new PermanentOperationError("the plugin thinks it failed"));
    const runId = await start([unsafeWrite]);
    expect(await work(runId)).toMatchObject({ unknown: true });
    await repairScheduling(database, 0);
    expect(await getRun(runId)).toMatchObject({ waitReason: "RECONCILIATION", steps: [{ status: "UNKNOWN" }] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("stop for a person when an unsafe one hangs or returns no receipt", async () => {
    send.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce({ receiverId: "", receipt: {} });
    expect(await work(await start([unsafeWrite]), { attemptMs: 200 })).toMatchObject({ unknown: true });
    expect(await work(await start([unsafeWrite]))).toMatchObject({ unknown: true });
  });

  it("may be retried when an unsafe one certainly was not sent", async () => {
    send.mockRejectedValueOnce(new WriteNotSentError("no connection", true));
    const runId = await start([unsafeWrite]);
    expect(await work(runId)).toMatchObject({ failed: true, settlement: { retryScheduled: true } });
    expect(await record(runId)).toMatchObject([{ status: "PREPARED" }]);
    expect(await work(runId)).toMatchObject({ runCompleted: true });
    expect((await writesOf(runId)).map(({ invocationStatus }) => invocationStatus).sort()).toEqual(["FAILED", "SUCCEEDED"]);

    send.mockRejectedValueOnce(new WriteNotSentError("refused here", false));
    const final = await start([unsafeWrite]);
    expect(await work(final)).toMatchObject({ settlement: { runFailed: true } });
    expect(await record(final)).toMatchObject([{ status: "FAILED_FINAL" }]);
  });

  it("send nothing for an input the write does not take, or a contract that changed", async () => {
    expect(await work(await start([write("charge")], { amount: "five" }))).toMatchObject({ failure: { code: "INVALID_WRITE_INPUT", retryable: false } });
    const runId = await start([write("charge")]);
    const changed = new PluginRegistry([{ name: "test", apiVersion: 1, writes: [{ ...contract, name: "charge", effectClass: "UNSAFE_WRITE" }] }]);
    expect(await work(runId, { installed: changed })).toMatchObject({ failure: { code: "TOOL_CONTRACT_MISMATCH" } });
    expect(send).not.toHaveBeenCalled();
    expect(await record(runId)).toEqual([]);
  });

  it("send only the payload that was approved", async () => {
    const approved = async () => {
      const runId = await start([step, approval, write("pay")]);
      await work(runId);
      const { approvals: [asked] } = await ok("GET", `/runs/${runId}/approvals`);
      await ok("POST", `/approvals/${asked.id}/decisions`, {
        decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: asked.proposalHash, payloadHash: asked.payloadHash,
      });
      return runId;
    };
    expect(await work(await approved())).toMatchObject({ runCompleted: true });
    expect(send.mock.calls[0]![0]).toEqual({ amount: 10 });

    // Changed after the decision, as only a fault or an attacker could.
    const tampered = await approved();
    await database.query(`UPDATE workflow_steps SET input_json = '{"amount": 1000000}' WHERE run_id = $1 AND kind = 'TOOL'`, [tampered]);
    expect(await work(tampered)).toMatchObject({ failure: { code: "PUBLICATION_NOT_APPROVED" } });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("commit nothing for a run cancelled meanwhile", async () => {
    const runId = await start([write("charge")]);
    send.mockImplementationOnce(async () => {
      await ok("POST", `/runs/${runId}/cancel`);
      return { receiverId: "late", receipt: {} };
    });
    expect(await work(runId)).toMatchObject({ cancelled: true });
    expect(await writesOf(runId)).toMatchObject([{ invocationStatus: "UNKNOWN" }]);
  });
});
