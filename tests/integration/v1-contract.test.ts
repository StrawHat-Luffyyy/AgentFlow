// Every /v1 operation against the contract it is documented by: what it answers must fit the schema, and
// hold nothing the schema leaves out (AUDIT.md D-03).
import { PluginRegistry } from "@agentflow/plugins";
import { researchPlugin } from "@agentflow/research";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { AgentHarness, ProviderRegistry, ToolRegistry } from "@agentflow/harness";
import { ScriptedResearchProvider } from "@agentflow/research";
import { repairScheduling } from "../../packages/runtime/src/index.ts";
import { errorSchema, operations, type Operation, type OperationName } from "../../packages/shared/src/contract.ts";
import { Queue, type Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { openApiDocument } from "../../apps/api/src/openapi.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { processOperationJob } from "../../apps/worker/src/worker.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `v1-owner-${suffix}`, guest = `v1-guest-${suffix}`;

let database: Database, queue: Queue, server: Server, baseUrl: string;
const answered = new Set<OperationName>();

/** Fields the API sends without promising them. Anything else that is not in the document is a mistake. */
const unpromised: Partial<Record<OperationName, (body: any) => void>> = {
  listRunHarnessOperations: (body) => { for (const entry of body.operations) delete entry.continuationState; },
  getRunUsage: (body) => { for (const entry of body.usage) delete entry.raw; },
  decideApproval: (body) => { delete body.run.checkpoint.snapshot; },
  ...Object.fromEntries((["createRun", "getRun", "pauseRun", "resumeRun", "cancelRun", "reconcileToolExecution"] as const)
    .map((name) => [name, (body: any) => { delete body.checkpoint.snapshot; }])),
};

async function send(token: string | null, method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as any };
}

/** Calls an operation at its /v1 path and holds the answer against the contract. */
async function call(name: OperationName, input: { id?: string; query?: string; body?: unknown; as?: string } = {}) {
  const operation: Operation = operations[name];
  const path = `/v1${operation.path.replace("{id}", input.id ?? "")}${input.query ? `?${input.query}` : ""}`;
  const { status, body } = await send(input.as ?? owner, operation.method.toUpperCase(), path, input.body);
  expect([name, status, status >= 400 ? body : null]).toEqual([name, operation.status ?? 200, null]);
  const promised = structuredClone(body);
  unpromised[name]?.(promised);
  expect(operation.response.parse(promised), name).toEqual(promised);
  answered.add(name);
  return body;
}

/** Runs the ready steps of a run as a worker would, until it waits or ends. */
async function work(runId: string) {
  const harness = new AgentHarness(new ProviderRegistry().register(new ScriptedResearchProvider()), new ToolRegistry());
  for (let steps = 0; steps < 20; steps += 1) {
    const step = (await database.query(
      `SELECT ws.id, ws.dispatch_generation, wr.workflow_version_id FROM workflow_steps ws JOIN workflow_runs wr ON wr.id = ws.run_id
       WHERE ws.run_id = $1 AND ws.status = 'READY'`, [runId])).rows[0];
    if (!step) return;
    await processOperationJob(database, "v1-worker", 15_000, {
      data: { runId, operationId: step.id, workflowVersionId: step.workflow_version_id, dispatchGeneration: step.dispatch_generation },
    } as Job, undefined, undefined, harness, undefined, undefined, undefined, new PluginRegistry([researchPlugin]));
  }
  throw new Error("The run did not come to rest");
}

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`v1-contract-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  // Tokens equal the ids here, for short tests.
  server = createApp(database, queue, [owner, guest].map((id) => ({
    id, roles: ["operator", "research-reviewer"], tokenHash: createHash("sha256").update(id).digest("hex"),
  })), { plugins: new PluginRegistry([researchPlugin]), webhookKey: "k".repeat(32) }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("every operation answers as documented", () => {
  it("for a run with model calls, an approval and an external write", async () => {
    const reference = (await send(owner, "POST", "/reference-workflows/cloud-comparison", { mode: "scripted" })).body;
    const { id } = await call("createRun", { body: {
      workflowVersionId: reference.workflowVersionId, maxTokens: 1_000_000,
      input: { publicationTarget: `controlled://publications/v1-${suffix}`, assumptions: { scope: "a", geography: "b", pricing: "c" } },
    } });
    await work(id);
    const { approvals: [approval] } = await call("listPendingApprovals", { query: `runId=${id}` });
    await call("decideApproval", { id: approval.id, body: {
      decisionRequestId: randomUUID(), decision: "APPROVE", proposalHash: approval.proposalHash, payloadHash: approval.payloadHash,
    } });
    await work(id);
    expect(await call("getRun", { id })).toMatchObject({ publicStatus: "SUCCEEDED", steps: expect.objectContaining({ length: 9 }) });

    // Not empty, or the entries would go unchecked.
    expect((await call("listRunEvents", { id })).events.length).toBeGreaterThan(5);
    expect((await call("listRunAttempts", { id })).attempts.length).toBeGreaterThan(5);
    expect((await call("listRunApprovals", { id })).approvals).toMatchObject([{ decision: "APPROVE" }]);
    expect((await call("listRunToolExecutions", { id })).executions).toHaveLength(1);
    const { operations: calls } = await call("listRunHarnessOperations", { id });
    expect(calls[0].calls).toHaveLength(1);
    const usage = await call("getRunUsage", { id });
    expect(usage.usage.length).toBe(usage.summary.byStep.length);
    expect(usage.summary.budget.maxTokens).toBe(1_000_000);
    expect((await call("getUsage")).byModel).toHaveLength(1);
    expect((await call("getLimits")).inUse.tokensToday).toBeGreaterThan(0);
    expect((await call("listRuns", { query: "status=SUCCEEDED&limit=1" })).runs).toMatchObject([{ id }]);
  });

  it("for workflows and run control", async () => {
    const workflow = await call("createWorkflow", { body: { name: `v1-${suffix}` } });
    const version = await call("createWorkflowVersion", { id: workflow.id, body: { version: 1 } });
    expect((await call("listWorkflows")).workflows.length).toBeGreaterThan(0);
    expect((await call("getWorkflow", { id: workflow.id })).versions).toHaveLength(1);
    const { id } = await call("createRun", { body: { workflowVersionId: version.id, input: {} } });
    expect((await call("pauseRun", { id })).control).toBe("PAUSED");
    expect((await call("resumeRun", { id })).control).toBe("RUN");
    expect((await call("cancelRun", { id })).lifecycle).toBe("CANCELLED");
  });

  it("for an external write whose outcome is unknown", async () => {
    const workflow = await call("createWorkflow", { body: { name: `v1-unknown-${suffix}` } });
    const version = await call("createWorkflowVersion", { id: workflow.id, body: { version: 1, definition: { steps: [
      { key: "publish", kind: "TOOL", handler: "publish-report", effectClass: "UNSAFE_WRITE" },
    ] } } });
    const run = await call("createRun", { body: { workflowVersionId: version.id, input: {} } });
    // Written directly: only a crash at the wrong moment produces one.
    const step = run.steps[0].id, attempt = randomUUID(), record = randomUUID(), execution = randomUUID();
    await database.query(`INSERT INTO step_attempts (id, step_id, attempt_no, epoch, worker_id, status, deadline_at) VALUES ($1, $2, 1, 1, 'v1', 'FAILED', now())`, [attempt, step]);
    await database.query(
      `INSERT INTO idempotency_records (id, run_id, operation_id, scope, tool_namespace, idempotency_key, request_hash, status, receiver_account, retention_until)
       VALUES ($1, $2, $3, 'v1', 'publish-report', $4, repeat('0', 64), 'UNKNOWN', 'v1', now() + interval '1 day')`, [record, run.id, step, `v1-${suffix}`]);
    await database.query(
      `INSERT INTO tool_executions (id, run_id, step_id, attempt_id, tool_name, tool_version, effect_class, request_hash, idempotency_record_id, invocation_status)
       VALUES ($1, $2, $3, $4, 'publish-report', '1', 'UNSAFE_WRITE', repeat('0', 64), $5, 'UNKNOWN')`, [execution, run.id, step, attempt, record]);
    await database.query("UPDATE workflow_steps SET status = 'UNKNOWN' WHERE id = $1", [step]);
    await database.query("UPDATE workflow_runs SET wait_reason = 'RECONCILIATION' WHERE id = $1", [run.id]);
    expect((await call("listRunToolExecutions", { id: run.id })).executions).toMatchObject([{ invocationStatus: "UNKNOWN", receipt: null }]);
    expect((await call("reconcileToolExecution", { id: execution, body: { resolution: "FAIL_FINAL" } })).lifecycle).toBe("FAILED");
  });

  it("for a step that a customer's worker runs", async () => {
    const workflow = await call("createWorkflow", { body: { name: `v1-remote-${suffix}` } });
    const version = await call("createWorkflowVersion", { id: workflow.id, body: { version: 1, definition: { steps: [
      { key: "charge", kind: "REMOTE", handler: "v1-charge", effectClass: "RECEIVER_IDEMPOTENT_WRITE" },
    ] } } });
    const claim = { workerId: "v1", handlers: ["v1-charge"] };
    expect(await call("claimStep", { body: claim })).toEqual({ step: null });
    const run = await call("createRun", { body: { workflowVersionId: version.id, input: { cents: 5 }, retryPolicy: { initialBackoffMs: 0, maxBackoffMs: 0 } } });
    const { step: first } = await call("claimStep", { body: claim });
    expect(first).toMatchObject({ runId: run.id, input: { cents: 5 }, attemptNo: 1 });
    await call("heartbeatStep", { id: first.attemptId, body: {} });
    expect(await call("failStep", { id: first.attemptId, body: { message: "busy", retryable: true } })).toMatchObject({ stepStatus: "RETRY_WAIT" });
    await repairScheduling(database, 60_000);
    const { step: second } = await call("claimStep", { body: claim });
    expect((await call("completeStep", { id: second.attemptId, body: { output: { charged: true } } })).stepStatus).toBe("SUCCEEDED");
    expect(await call("getRun", { id: run.id })).toMatchObject({ publicStatus: "SUCCEEDED" });
  });

  it("for webhooks", async () => {
    const { endpoint } = await call("createWebhookEndpoint", { body: { url: "https://hooks.example.com/v1" } });
    expect((await call("listWebhookEndpoints")).endpoints).toHaveLength(1);
    expect((await call("changeWebhookEndpoint", { id: endpoint.id, body: { description: "changed" } })).description).toBe("changed");
    await call("rotateWebhookSecret", { id: endpoint.id });
    const delivery = await call("testWebhookEndpoint", { id: endpoint.id });
    expect((await call("listWebhookDeliveries", { id: endpoint.id, query: "status=PENDING" })).deliveries).toMatchObject([{ id: delivery.id }]);
    await call("redeliverWebhook", { id: delivery.id });
    await call("deleteWebhookEndpoint", { id: endpoint.id });
  });

  it("for keys, members, invitations and the audit log", async () => {
    const { key } = await call("createApiKey", { body: { name: "v1", role: "viewer", expiresAt: new Date(Date.now() + 60_000).toISOString() } });
    const rotated = await call("rotateApiKey", { id: key.id });
    expect((await call("listApiKeys")).keys).toHaveLength(2);
    await call("getCaller", { as: rotated.token });
    expect((await call("revokeApiKey", { id: rotated.key.id })).revokedAt).not.toBeNull();

    const { invitation } = await call("createInvitation", { body: { name: "someone", role: "viewer" } });
    expect((await call("listInvitations")).invitations).toHaveLength(1);
    await call("revokeInvitation", { id: invitation.id });
    const { token } = await call("createInvitation", { body: { name: "guest", role: "admin" } });
    const { member, environmentId } = await call("acceptInvitation", { as: guest, body: { token } });
    expect((await call("listOrganizations", { as: guest })).organizations).toHaveLength(2);
    expect((await call("listMembers")).members).toHaveLength(2);

    // A key left behind, so that `activeKeys` has an entry.
    await fetch(`${baseUrl}/v1/api-keys`, {
      method: "POST", body: JSON.stringify({ name: "left", role: "viewer" }),
      headers: { authorization: `Bearer ${guest}`, "content-type": "application/json", "x-agentflow-environment": environmentId },
    });
    expect((await call("changeMember", { id: member.id, body: { role: "viewer", reviewerRoles: [] } })).activeKeys).toHaveLength(1);
    expect((await call("removeMember", { id: member.id, query: "revokeKeys=true" })).keysRevoked).toBe(1);
    expect((await call("listAuditLog", { query: "limit=2" })).nextCursor).not.toBeNull();
  });

  // Last, once the tests above have run.
  it("and none was left out", () => expect(Object.keys(operations).filter((name) => !answered.has(name as OperationName))).toEqual([]));
});

describe("refusals", () => {
  const refused = async (method: string, path: string, body?: unknown, token: string | null = owner) => {
    const answer = await send(token, method, path, body);
    errorSchema.parse(answer.body);
    return answer;
  };

  it("refuses a field or a query parameter it does not know, which the older paths ignore", async () => {
    const workflow = (await send(owner, "POST", "/workflows", { name: `strict-${suffix}` })).body;
    const definition = { steps: [{ key: "a", handler: "finalize", timeout: 5 }] };
    expect(await refused("POST", `/v1/workflows/${workflow.id}/versions`, { version: 1, definition })).toMatchObject({
      status: 400, body: { error: "VALIDATION_ERROR", details: [{ code: "unrecognized_keys", path: ["definition", "steps", 0], keys: ["timeout"] }] },
    });
    const version = await send(owner, "POST", `/workflows/${workflow.id}/versions`, { version: 1, definition });
    expect(version.status).toBe(201);

    // A limit with a typo in its name must not start a run without the limit.
    const run = { workflowVersionId: version.body.id, input: {}, maxToken: 10 };
    expect((await refused("POST", "/v1/runs", run)).status).toBe(400);
    expect((await send(owner, "GET", `/v1/runs?workflowId=${workflow.id}`)).body.total).toBe(0);
    const started = await send(owner, "POST", "/runs", run);
    expect(started.status).toBe(201);

    expect((await refused("GET", "/v1/runs?state=FAILED")).status).toBe(400);
    expect((await send(owner, "GET", "/runs?state=FAILED")).status).toBe(200);
    expect((await refused("GET", "/v1/me?x=1")).status).toBe(400);
    expect((await refused("POST", `/v1/runs/${started.body.id}/cancel`, { reason: "x" })).status).toBe(400);
    expect((await send(owner, "GET", `/v1/runs/${started.body.id}`)).body.lifecycle).toBe("OPEN");
  });

  it("answers failures in the documented shape", async () => {
    expect((await refused("GET", "/v1/runs", undefined, null)).status).toBe(401);
    expect((await refused("GET", `/v1/runs/${randomUUID()}`)).status).toBe(404);
    expect((await refused("GET", "/v1/runs/nope")).status).toBe(400);
    expect((await refused("POST", "/v1/runs")).status).toBe(400);
    const { token } = (await send(owner, "POST", "/v1/api-keys", { name: "viewer", role: "viewer" })).body;
    expect((await refused("POST", "/v1/runs", {}, token)).status).toBe(403);
    expect((await send(owner, "GET", "/v1/audit-log?limit=1")).body.entries).toMatchObject([{ action: "ACCESS_DENIED", target: "POST /v1/runs" }]);
  });
});

it("serves its OpenAPI document to anyone", async () => {
  const { status, body } = await send(null, "GET", "/v1/openapi.json");
  expect(status).toBe(200);
  expect(body).toEqual(openApiDocument());
});
