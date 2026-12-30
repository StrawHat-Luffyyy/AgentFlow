// Limits per environment and fair dispatch (AUDIT.md P-03, S-02; ARCHITECTURE.md, Decision 10).
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { createOutboxDispatcher } from "../../apps/api/src/outbox.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { createOperationWorker, processOperationJob } from "../../apps/worker/src/worker.ts";
import { createDatabase, migrate, withTenantTransaction, type Database } from "../../packages/db/src/index.ts";
import { AgentHarness, DeterministicFakeProvider, ProviderRegistry, ToolRegistry } from "../../packages/harness/src/index.ts";
import {
  claimOperation, claimRemoteStep, completeOperation, controlRun, createRun, createWorkflow, createWorkflowVersion, executeDeterministicOperation,
  getEnvironmentLimits, personalTenant, setEnvironmentSettings, type EnvironmentLimitDefaults, type TenantScope,
} from "../../packages/runtime/src/index.ts";
import { operationJobSchema, operationOfDelivery, type OperationJob, type WorkflowDefinition } from "../../packages/shared/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const connection = redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379");
const suffix = randomUUID().slice(0, 8);
const callers = { busy: `busy-${suffix}`, quiet: `quiet-${suffix}`, third: `third-${suffix}` };
const oneStep: WorkflowDefinition = { steps: [{ key: "only", kind: "DETERMINISTIC", handler: "generate-summary" }] };

let database: Database, queue: Queue, server: Server, baseUrl: string;
const tenants = {} as Record<keyof typeof callers, TenantScope>;
const versions = {} as Record<keyof typeof callers, string>;
const closers: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`fair-${suffix}`, { connection });
  const app = createApp(database, queue, Object.values(callers).map((id) => ({
    id, roles: [], tokenHash: createHash("sha256").update(id).digest("hex"),
  })), { runLimits: { maxOpenRuns: 1_000, maxTokens: 5_000 }, requestsPerMinute: 900 });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await database.query("TRUNCATE workflows CASCADE");
  await queue.obliterate({ force: true });
  for (const who of Object.keys(callers) as Array<keyof typeof callers>) {
    tenants[who] = await personalTenant(database, callers[who]);
    await setEnvironmentSettings(database, tenants[who].environmentId, { maxOpenRuns: null, maxRunningSteps: null, maxTokensPerDay: null });
    const workflow = await createWorkflow(database, tenants[who], { name: "work", description: "", ownerId: callers[who] });
    versions[who] = (await createWorkflowVersion(database, tenants[who], workflow.id, 1, oneStep)).id;
  }
});
afterEach(async () => { for (const close of closers.splice(0)) await close(); });
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.obliterate({ force: true }).catch(() => undefined);
  await queue?.close();
  await database?.end();
});

async function start(who: keyof typeof callers, count: number, options: { limits?: Parameters<typeof createRun>[3]; versionId?: string } = {}) {
  const runs = [];
  for (let index = 0; index < count; index += 1) {
    runs.push(await createRun(database, tenants[who], { workflowVersionId: options.versionId ?? versions[who], input: { index }, startedBy: who }, options.limits));
  }
  return runs;
}
const dispatcher = (minDepth: number, defaults: EnvironmentLimitDefaults = {}) => createOutboxDispatcher(database, queue, 25, { ...defaults, minDepth });

/** Whose deliveries the queue holds, next to be taken first. */
async function line(): Promise<string[]> {
  const ids = (await queue.getRanges(["waiting"], 0, -1)).reverse().map((id) => operationOfDelivery(id)!);
  const owners = await database.query<{ id: string; environment_id: string }>("SELECT id, environment_id FROM workflow_steps WHERE id = ANY($1::uuid[])", [ids]);
  const names = Object.entries(tenants).map(([name, { environmentId }]) => [environmentId, name] as const);
  return ids.map((id) => new Map(names).get(owners.rows.find((row) => row.id === id)!.environment_id)!);
}
/** Takes the next deliveries off the queue, as workers do. */
async function take(count: number): Promise<OperationJob[]> {
  const jobs = (await queue.getJobs(["waiting"], 0, -1, true)).slice(0, count);
  await Promise.all(jobs.map((job) => job.remove()));
  return jobs.map((job) => operationJobSchema.parse(job.data));
}
const claim = (job: OperationJob, defaults: EnvironmentLimitDefaults = {}) =>
  claimOperation(database, job, `w-${randomUUID()}`, 15_000, 15_000, defaults);
const running = async (who: keyof typeof callers) =>
  (await getEnvironmentLimits(database, tenants[who], {})).inUse.runningSteps;

describe("fair dispatch", () => {
  it("alternates between environments, whatever the length of their backlogs", async () => {
    await start("busy", 20);
    await start("quiet", 2);
    await start("third", 3);
    expect(await dispatcher(9).dispatchOnce()).toBe(9);
    const order = await line();
    expect(order.slice(0, 3).sort()).toEqual(["busy", "quiet", "third"]);
    expect(order.slice(3, 6).sort()).toEqual(["busy", "quiet", "third"]);
    expect(order.slice(6)).toEqual(["busy", "third", "busy"]);
  }, 30_000);

  it("counts what an environment already has running or queued", async () => {
    await start("busy", 10);
    await dispatcher(4).dispatchOnce();
    for (const job of await take(2)) expect(await claim(job)).not.toBeNull();
    await start("quiet", 5);
    // Busy has two running and two queued. Quiet's first two come before those, and its next two
    // before busy's fifth.
    await dispatcher(7).dispatchOnce();
    expect(await line()).toEqual(["quiet", "quiet", "busy", "busy", "quiet", "quiet", "busy"]);
  }, 30_000);

  it("does not count steps on an environment's own workers, which take nothing from the others", async () => {
    const workflow = await createWorkflow(database, tenants.busy, { name: "remote", description: "", ownerId: callers.busy });
    const { id: versionId } = await createWorkflowVersion(database, tenants.busy, workflow.id, 2,
      { steps: [{ key: "theirs", kind: "REMOTE", handler: "theirs", effectClass: "PURE", timeoutMs: 60_000 }] });
    await start("busy", 3, { versionId });
    for (let count = 0; count < 3; count += 1) {
      expect(await claimRemoteStep(database, tenants.busy, callers.busy, { workerId: "w", handlers: ["theirs"], leaseMs: 60_000 })).not.toBeNull();
    }
    expect(await running("busy")).toBe(3);
    await start("busy", 2);
    await start("quiet", 2);
    await dispatcher(4).dispatchOnce();
    expect(await line()).toEqual(["busy", "quiet", "busy", "quiet"]);
  }, 30_000);

  it("lets an environment with little in hand past a queue filled by a busy one, but not for ever", async () => {
    await start("busy", 12);
    const full = dispatcher(6);
    await full.dispatchOnce();
    for (const job of await take(3)) await claim(job);
    await full.dispatchOnce();
    expect(await line()).toEqual(Array(6).fill("busy"));

    // Three of busy's steps run, so quiet's first three come before its fourth, though the queue is full.
    await start("quiet", 5);
    expect(await full.dispatchOnce()).toBe(3);
    const mine = await line();
    expect(mine).toEqual([...Array(3).fill("quiet"), ...Array(6).fill("busy")]);
    expect(await full.dispatchOnce()).toBe(0);
    const taken = await take(3);
    expect(taken.map((job) => job.runId)).toEqual((await database.query<{ id: string }>(
      "SELECT id FROM workflow_runs WHERE environment_id = $1 ORDER BY created_at LIMIT 3", [tenants.quiet.environmentId])).rows.map((row) => row.id));
    for (const job of taken) await claim(job);

    // Both have three running now: quiet waits its turn, and nothing passes busy's delivery.
    await full.dispatchOnce();
    expect((await line())[0]).toBe("busy");
  }, 30_000);

  it("keeps an environment's own work in order", async () => {
    const runs = await start("busy", 6);
    await dispatcher(3).dispatchOnce();
    await take(0);
    const first = await take(3);
    await dispatcher(3).dispatchOnce();
    expect([...first, ...await take(3)].map((job) => job.runId)).toEqual(runs.map((run) => run.id));
  }, 30_000);

  it("keeps the queue as short as the workers allow, and longer only when they run dry", async () => {
    await start("busy", 40);
    const one = dispatcher(1);
    const published = [];
    for (let pass = 0; pass < 4; pass += 1) {
      published.push(await one.dispatchOnce());
      await take(100);
    }
    expect(published).toEqual([1, 2, 4, 8]);
    // Now nobody takes anything: at most one more filling, then nothing.
    expect(await one.dispatchOnce()).toBe(16);
    for (let pass = 0; pass < 8; pass += 1) expect(await one.dispatchOnce()).toBe(0);
    // It has gone back to its shortest meanwhile, and grows from there once work is taken again.
    await take(100);
    expect(await one.dispatchOnce()).toBe(2);
  }, 30_000);

  it("goes on delivering after Redis loses the queue", async () => {
    await start("busy", 5);
    const one = dispatcher(2);
    expect(await one.dispatchOnce()).toBe(2);
    await queue.obliterate({ force: true });
    expect(await one.dispatchOnce()).toBe(3);
  }, 30_000);
});

describe("steps running at once", () => {
  it("never exceeds the limit, whoever claims at the same moment, and offers refused steps again", async () => {
    await setEnvironmentSettings(database, tenants.busy.environmentId, { maxRunningSteps: 2 });
    await start("busy", 8);
    await start("quiet", 2);
    // Deliveries made without regard to the limit, as by a second API process at the same moment.
    const jobs = (await database.query<{ payload_json: unknown }>("SELECT payload_json FROM outbox")).rows.map((row) => operationJobSchema.parse(row.payload_json));
    await database.query("UPDATE outbox SET published_at = now()");
    const claims = await Promise.all(jobs.map((job) => claim(job)));
    expect(claims.filter((entry) => entry !== null)).toHaveLength(4);
    expect([await running("busy"), await running("quiet")]).toEqual([2, 2]);

    // Refused ones are ready, unattempted, and wait in the outbox while there is no room.
    const refused = await database.query("SELECT status, attempt_count, dispatch_generation FROM workflow_steps WHERE status = 'READY'");
    expect(refused.rows).toEqual(Array.from({ length: 6 }, () => ({ status: "READY", attempt_count: 0, dispatch_generation: 2 })));
    await database.query("UPDATE outbox SET available_at = now() WHERE published_at IS NULL");
    expect(await dispatcher(50).dispatchOnce()).toBe(0);

    const mine = claims.find((entry) => entry !== null && jobs.slice(0, 8).some((job) => job.runId === entry.runId))!;
    await completeOperation(database, mine, executeDeterministicOperation(mine));
    expect(await dispatcher(50).dispatchOnce()).toBe(1);
    expect(await claim((await take(1))[0]!)).not.toBeNull();
    expect(await running("busy")).toBe(2);
  }, 30_000);

  it("uses the installation's limit where an environment has none, and the environment's where it has", async () => {
    await setEnvironmentSettings(database, tenants.quiet.environmentId, { maxRunningSteps: 3 });
    await start("busy", 5);
    await start("quiet", 5);
    await dispatcher(50, { maxRunningSteps: 1 }).dispatchOnce();
    expect((await line()).sort()).toEqual(["busy", "quiet", "quiet", "quiet"]);
    for (const job of await take(10)) expect(await claim(job, { maxRunningSteps: 1 })).not.toBeNull();
  }, 30_000);

  it("does not offer a refused step again once its run is cancelled", async () => {
    await setEnvironmentSettings(database, tenants.busy.environmentId, { maxRunningSteps: 1 });
    const [first, second] = await start("busy", 2);
    const jobs = (await database.query<{ payload_json: unknown }>("SELECT payload_json FROM outbox")).rows.map((row) => operationJobSchema.parse(row.payload_json));
    expect(await claim(jobs.find((job) => job.runId === first!.id)!)).not.toBeNull();
    await controlRun(database, tenants.busy, second!.id, "cancel");
    expect(await claim(jobs.find((job) => job.runId === second!.id)!)).toBeNull();
    expect((await database.query("SELECT 1 FROM outbox WHERE run_id = $1", [second!.id])).rowCount).toBe(1);
  }, 30_000);

  it("finishes a backlog under the limit with real workers, and lets the others through", async () => {
    await setEnvironmentSettings(database, tenants.busy.environmentId, { maxRunningSteps: 2 });
    let most = 0;
    const active = new Map<string, number>();
    const busyRuns = new Set((await start("busy", 24)).map((run) => run.id));
    await start("quiet", 6);
    const service = dispatcher(1);
    const workers = [1, 2].map((n) => createOperationWorker({
      database, connection, workerId: `real-${n}`, leaseMs: 15_000, concurrency: 6, queueName: queue.name,
      faultHooks: { hit: async (boundary, operation) => {
        if (boundary !== "before-operation" || !busyRuns.has(operation.runId)) return;
        active.set(operation.operationId, 1);
        most = Math.max(most, await running("busy"));
        await new Promise((resolve) => setTimeout(resolve, 20));
      } },
    }));
    service.start();
    closers.push(async () => { await Promise.all(workers.map((worker) => worker.close())); });
    try {
      await expect.poll(async () => (await database.query("SELECT 1 FROM workflow_runs WHERE lifecycle = 'SUCCEEDED'")).rowCount, { timeout: 25_000 }).toBe(30);
    } finally {
      // Stopping the dispatcher closes its queue, which the other tests still use.
      await service.stop();
      queue = new Queue(queue.name, { connection });
    }
    expect([most, active.size]).toEqual([2, 24]);
  }, 40_000);
});

describe("open runs and tokens", () => {
  const agent = { steps: [{ key: "think", kind: "AGENT", handler: "agent", provider: "fake", model: "fake-model", instructions: "x", allowedTools: [], maxTurns: 1, outputKey: "one" }] } as unknown as WorkflowDefinition;

  it("applies an environment's own limit on open runs, above or below the default", async () => {
    const limits = { limits: { maxOpenRuns: 2 } };
    await setEnvironmentSettings(database, tenants.busy.environmentId, { maxOpenRuns: 3 });
    await setEnvironmentSettings(database, tenants.quiet.environmentId, { maxOpenRuns: 0 });
    await start("busy", 3, { limits });
    await expect(start("busy", 1, { limits })).rejects.toThrow("already has 3 open runs");
    await expect(start("quiet", 1, { limits })).rejects.toThrow("already has 0 open runs");
    await start("third", 2, { limits });
    await expect(start("third", 1, { limits })).rejects.toThrow("already has 2 open runs");
  }, 30_000);

  it("stops calling models once the day's tokens are used, and refuses new agent runs", async () => {
    const { environmentId } = tenants.busy;
    const workflow = await createWorkflow(database, tenants.busy, { name: "agent", description: "", ownerId: callers.busy });
    const versionId = (await createWorkflowVersion(database, tenants.busy, workflow.id, 1, agent)).id;
    await setEnvironmentSettings(database, environmentId, { maxTokensPerDay: 50 });
    const runs = await start("busy", 3, { versionId });
    const execute = async (runId: string) => {
      const payload = (await database.query<{ payload_json: unknown }>("SELECT payload_json FROM outbox WHERE run_id = $1", [runId])).rows[0]!.payload_json;
      const fake = new DeterministicFakeProvider([{
        text: "ok", toolCalls: [], finishReason: "stop",
        usage: { provenance: "reported", inputTokens: 40, outputTokens: 20, cachedInputTokens: 0, reasoningTokens: 0, raw: {} },
        providerRequestId: null, resolvedModel: "fake-model", opaqueState: null,
      }]);
      const harness = new AgentHarness(new ProviderRegistry().register(fake), new ToolRegistry());
      const result = await processOperationJob(database, "tokens", 15_000, { data: payload } as never, undefined, undefined, harness);
      return { result, calls: fake.calls.length };
    };
    // The first call passes the limit, which stops nothing that is already paid for.
    expect(await execute(runs[0]!.id)).toMatchObject({ result: { runCompleted: true }, calls: 1 });
    expect(await execute(runs[1]!.id)).toMatchObject({ result: { budgetExceeded: true }, calls: 0 });
    const stopped = await database.query("SELECT lifecycle, failure_json FROM workflow_runs WHERE id = $1", [runs[1]!.id]);
    expect(stopped.rows).toMatchObject([{ lifecycle: "BUDGET_EXCEEDED", failure_json: {
      code: "ENVIRONMENT_TOKEN_LIMIT_REACHED", environment: { tokensToday: 60, maxTokensPerDay: 50 },
    } }]);
    await expect(start("busy", 1, { versionId })).rejects.toThrow("has used its 50 tokens for today");
    await start("busy", 1); // uses no model

    // Yesterday's tokens do not count.
    await database.query("UPDATE usage_records SET created_at = created_at - interval '1 day'");
    expect(await execute(runs[2]!.id)).toMatchObject({ result: { runCompleted: true }, calls: 1 });
  }, 30_000);

  it("shows an environment its limits and use, and lets no tenant change them", async () => {
    await setEnvironmentSettings(database, tenants.busy.environmentId, { maxRunningSteps: 4 });
    await start("busy", 2);
    const answer = await fetch(`${baseUrl}/limits`, { headers: { authorization: `Bearer ${callers.busy}` } });
    expect(await answer.json()).toEqual({
      limits: { maxOpenRuns: 1_000, maxRunningSteps: 4, maxTokensPerDay: null, maxTokensPerRun: 5_000, requestsPerMinute: 900 },
      separateApprovers: false,
      inUse: { openRuns: 2, runningSteps: 0, tokensToday: 0 },
    });
    await expect(withTenantTransaction(database, tenants.busy.environmentId, (transaction) =>
      transaction.query("UPDATE environments SET max_running_steps = 99"))).rejects.toThrow("permission denied");
    const logged = await database.query("SELECT actor_id, detail_json FROM audit_log WHERE action = 'LIMITS_CHANGED' AND environment_id = $1 ORDER BY id DESC LIMIT 1", [tenants.busy.environmentId]);
    expect(logged.rows).toMatchObject([{ actor_id: null, detail_json: { from: { maxRunningSteps: null }, to: { maxRunningSteps: 4 } } }]);
  });
});
