// The SDK against a real API: its client starts and follows runs, its worker runs their steps (AUDIT.md D-04).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { AgentFlowClient, defineWorkflow, StepError, type WorkflowBuilder } from "@agentflow/sdk";
import { Worker } from "@agentflow/sdk/worker";
import { Queue } from "bullmq";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { repairScheduling } from "../../packages/runtime/src/index.ts";
import { projectWithSdk } from "../support/sdk-package.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `sdk-owner-${suffix}`;

let database: Database, queue: Queue, server: Server, baseUrl: string, client: AgentFlowClient, workerKey: string;
const running: Array<{ worker: Worker; done: Promise<void> }> = [];
const repair = () => repairScheduling(database, 0);
const until = (check: () => Promise<void>) => vi.waitFor(async () => { await repair(); await check(); }, { timeout: 10_000, interval: 50 });

async function start(workflow: WorkflowBuilder<any>, input: object = {}) {
  const { id } = await client.createWorkflow({ name: workflow.name });
  const version = await client.createWorkflowVersion(id, { version: 1, definition: workflow.definition });
  return client.createRun({ workflowVersionId: version.id, input, retryPolicy: { initialBackoffMs: 0, maxBackoffMs: 0 } });
}
function launch(workflow: WorkflowBuilder<any>) {
  const worker = new Worker({
    client: new AgentFlowClient({ baseUrl, token: workerKey }), workflows: [workflow], pollMs: 20, leaseMs: 1_000,
    handleSignals: false, logger: { info() {}, error() {} },
  });
  running.push({ worker, done: worker.run() });
}

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`sdk-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  server = createApp(database, queue, [{ id: owner, roles: ["operator", "reviewer"], tokenHash: createHash("sha256").update(owner).digest("hex") }],
    { requestsPerMinute: 100_000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new AgentFlowClient({ baseUrl, token: owner });
  workerKey = (await client.createApiKey({ name: "worker", role: "worker" })).token;
});
afterEach(async () => {
  for (const { worker } of running) worker.stop();
  await Promise.all(running.splice(0).map(({ done }) => done));
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

it("runs a defined workflow to its end, around an approval", async () => {
  const workflow = defineWorkflow<{ cents: number }>({ name: `sdk-${suffix}` })
    .step({ handler: "sdk-double", effectClass: "PURE", run: ({ cents }) => ({ doubled: cents * 2, at: new Date(0) }) })
    .approval({ key: "review", reviewerRole: "reviewer", expiresAfterMs: 60_000 })
    .step({ handler: "sdk-send", effectClass: "RECEIVER_IDEMPOTENT_WRITE", run: ({ doubled, at }, { idempotencyKey }) => ({ doubled, at, idempotencyKey }) });
  launch(workflow);
  const run = await start(workflow, { cents: 21 });
  await until(async () => expect((await client.getRun(run.id)).publicStatus).toBe("WAITING_APPROVAL"));
  const [approval] = (await client.listPendingApprovals({ runId: run.id })).approvals;
  await client.decideApproval(approval!.id, {
    decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: approval!.proposalHash, payloadHash: approval!.payloadHash,
  });
  await until(async () => expect((await client.getRun(run.id)).publicStatus).toBe("SUCCEEDED"));
  const { steps } = await client.getRun(run.id);
  expect(steps.at(-1)!.acceptedOutput).toEqual({ doubled: 42, at: "1970-01-01T00:00:00.000Z", idempotencyKey: `agentflow:${run.id}:${steps.at(-1)!.id}:0` });
  const listed = await client.listRuns({ workflowId: run.workflowId, limit: 10 });
  expect(listed.runs.map(({ id }) => id)).toEqual([run.id]);
});

it("never repeats an unsafe write that failed, unless the handler knows that nothing was sent", async () => {
  let calls = 0;
  const workflow = defineWorkflow({ name: `sdk-unsafe-${suffix}` }).step({
    handler: "sdk-unsafe", effectClass: "UNSAFE_WRITE",
    run() {
      calls += 1;
      throw calls === 1 ? new StepError("not connected", { effect: "NONE" }) : new Error("connection lost");
    },
  });
  launch(workflow);
  const run = await start(workflow);
  await until(async () => expect(await client.getRun(run.id)).toMatchObject({ waitReason: "RECONCILIATION" }));
  await repair();
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(calls).toBe(2);
  expect((await client.listRunToolExecutions(run.id)).executions.map((write) => write.invocationStatus)).toEqual(["FAILED", "UNKNOWN"]);
});

it("also leaves an unsafe write to an operator when what it returned cannot be recorded", async () => {
  const workflow = defineWorkflow({ name: `sdk-output-${suffix}` }).step({ handler: "sdk-output", effectClass: "UNSAFE_WRITE", run: () => ({ text: "\0" }) });
  launch(workflow);
  const run = await start(workflow);
  await until(async () => expect(await client.getRun(run.id)).toMatchObject({ waitReason: "RECONCILIATION" }));
  expect((await client.listRunAttempts(run.id)).attempts).toHaveLength(1);
});

it("stops the handler of a run that is cancelled", async () => {
  let reason: unknown;
  const workflow = defineWorkflow({ name: `sdk-cancel-${suffix}` }).step({
    handler: "sdk-cancel", effectClass: "PURE",
    run: (_input, { signal }) => new Promise<object>((_, reject) => signal.addEventListener("abort", () => { reason = signal.reason; reject(signal.reason); })),
  });
  launch(workflow);
  const run = await start(workflow);
  await until(async () => expect((await client.listRunAttempts(run.id)).attempts).toHaveLength(1));
  await client.cancelRun(run.id);
  await vi.waitFor(() => expect(reason).toMatchObject({ status: 409 }), 5_000);
  // Settled once the lease has run out: a worker that lost its claim reports nothing.
  await until(async () => expect((await client.getRun(run.id)).lifecycle).toBe("CANCELLED"));
});

it("commits one result when a worker of the packed SDK is killed in the middle of a step", async () => {
  // The example, in a project of its own, on plain Node.
  const project = projectWithSdk();
  const processes: Array<{ child: ReturnType<typeof spawn>; exited: Promise<unknown> }> = [];
  const example = (args: string[], token: string, workMs = 0) => {
    const child = spawn(process.execPath, ["worker.ts", ...args], {
      cwd: project.directory, stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, AGENTFLOW_URL: baseUrl, AGENTFLOW_TOKEN: token, LEASE_MS: "1000", POLL_MS: "50", WORK_MS: String(workMs) },
    });
    const launched = { child, exited: once(child, "exit") };
    processes.push(launched);
    return launched;
  };
  try {
    const starter = example(["start"], owner);
    await starter.exited;
    expect(starter.child.exitCode).toBe(0);
    const [{ id }] = (await client.listRuns({ limit: 1 })).runs as [{ id: string }];
    const attempts = async () => (await client.listRunAttempts(id)).attempts;

    const first = example([], workerKey, 60_000);
    await vi.waitFor(async () => expect(await attempts()).toHaveLength(1), 10_000);
    // Longer than a lease, which its heartbeats keep.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await repair();
    expect(await attempts()).toMatchObject([{ status: "RUNNING" }]);
    first.child.kill("SIGKILL");
    await first.exited;
    example([], workerKey);
    await until(async () => expect((await client.getRun(id)).publicStatus).toBe("SUCCEEDED"));

    const { steps } = await client.getRun(id);
    expect(steps.map((step) => step.acceptedOutput)).toEqual([{ totalCents: 300 }, { chargedCents: 300, reference: `agentflow:${id}:${steps[1]!.id}:0` }]);
    expect((await attempts()).map(({ stepKey, status }) => [stepKey, status]))
      .toEqual([["order-total", "ABANDONED"], ["order-total", "SUCCEEDED"], ["order-charge", "SUCCEEDED"]]);
    const committed = (await client.listRunEvents(id)).events.filter((event) => event.stepId === steps[0]!.id && event.type === "OPERATION_SUCCEEDED");
    expect(committed).toHaveLength(1);
  } finally {
    for (const { child, exited } of processes) {
      if (child.exitCode === null) child.kill("SIGKILL");
      await exited;
    }
    project.remove();
  }
}, 90_000);
