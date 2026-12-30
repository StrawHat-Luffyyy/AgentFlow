// Regression tests for run control, budget and error-handling defects found in AUDIT.md:
// R-01 (pause), R-02 (cost of aliased models), R-08 (truncated output), R-11 (creation key race),
// R-12 (usage of rejected responses), S-17 (who reconciled), R-09 (lease loss) and R-10 (tool timeouts).
import { PluginRegistry } from "@agentflow/plugins";
import { researchPlugin } from "@agentflow/research";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { AgentHarness, ProviderError, ProviderRegistry, ToolRegistry, type LLMProvider, type LLMResponse } from "@agentflow/harness";
import { Queue, type Job } from "bullmq";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { processOperationJob } from "../../apps/worker/src/worker.ts";
import { repairScheduling, type ExecutionFaultHooks } from "../../packages/runtime/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
const suffix = randomUUID().slice(0, 8);
const token = `safety-${suffix}`;
const owner = `safety-owner-${suffix}`;
const otherToken = `safety-other-${suffix}`;

let database: Database;
let queue: Queue;
let server: Server;
let baseUrl: string;

async function call<T = any>(method: string, path: string, body?: unknown, as = token): Promise<{ status: number; body: T }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { authorization: `Bearer ${as}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as T };
}

const agentStep = (extra: Record<string, unknown> = {}) => ({
  key: "think", kind: "AGENT", handler: "agent", provider: "safety", model: "model-x", instructions: "Answer.", maxTurns: 2, ...extra,
});
const publishStep = { key: "publish", kind: "TOOL", handler: "publish-report", toolVersion: "1", effectClass: "UNSAFE_WRITE" };

async function publish(steps: unknown[], definition: Record<string, unknown> = {}, as = token): Promise<string> {
  const workflow = await call("POST", "/workflows", { name: `safety-${randomUUID()}` }, as);
  const version = await call("POST", `/workflows/${workflow.body.id}/versions`, { version: 1, definition: { ...definition, steps } }, as);
  expect(version.status).toBe(201);
  return version.body.id;
}

async function start(steps: unknown[], extra: Record<string, unknown> = {}): Promise<string> {
  const run = await call("POST", "/runs", { workflowVersionId: await publish(steps), input: { topic: "safety" }, ...extra });
  expect(run.status).toBe(201);
  return run.body.id;
}

const response = (overrides: Partial<LLMResponse> = {}): LLMResponse => ({
  text: "answer", toolCalls: [], finishReason: "stop", providerRequestId: "request-1", resolvedModel: "model-x", opaqueState: null,
  usage: { provenance: "reported", inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0, reasoningTokens: null, raw: {} },
  ...overrides,
});

/** Delivers the run's newest queued operation to a worker whose model behaves as given. */
async function work(
  runId: string,
  execute: LLMProvider["execute"],
  hooks?: ExecutionFaultHooks,
  { leaseMs = 15_000, heartbeatMs = 5_000, tools = new ToolRegistry(), db = database } = {},
) {
  const provider: LLMProvider = {
    name: "safety", adapterVersion: "1",
    capabilities: { toolCalls: true, structuredOutput: false, streaming: false, contentTypes: ["text"], cancellation: true, serverSideState: false },
    execute,
  };
  const step = (await database.query(
    `SELECT ws.id, ws.dispatch_generation, wr.workflow_version_id FROM workflow_steps ws JOIN workflow_runs wr ON wr.id = ws.run_id
     WHERE ws.run_id = $1 AND ws.status = 'READY' ORDER BY ws.position LIMIT 1`, [runId])).rows[0];
  const job = { data: { runId, operationId: step.id, workflowVersionId: step.workflow_version_id, dispatchGeneration: step.dispatch_generation } } as Job;
  return processOperationJob(db, "safety-worker", leaseMs, job, heartbeatMs, 60_000,
    new AgentHarness(new ProviderRegistry().register(provider), tools), hooks, undefined, undefined, new PluginRegistry([researchPlugin]));
}

beforeAll(async () => {
  if (!/(?:_|-)test$/.test(new URL(databaseUrl).pathname)) throw new Error("Refusing to use a non-test database");
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`execution-safety-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  const credential = (id: string, secret: string) => ({ id, tokenHash: createHash("sha256").update(secret).digest("hex"), roles: ["operator"] });
  server = createApp(database, queue, [credential(owner, token), credential(`${owner}-other`, otherToken)], {
    plugins: new PluginRegistry([researchPlugin, { name: "test", apiVersion: 1, tools: [{
      name: "hang", version: "1", description: "Test", effectClass: "PURE", providerSchema: { type: "object" },
      inputSchema: z.unknown(), outputSchema: z.unknown(), execute: () => ({}),
    }] }]),
    modelPrices: { "safety/model-x": { inputPer1M: 1, outputPer1M: 1 } },
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
});

describe("pausing work in flight", () => {
  it("keeps the model response, parks the run, and continues on resume without calling the model again", async () => {
    const runId = await start([agentStep(), { key: "finalize", handler: "finalize" }]);
    let calls = 0;
    await work(runId, async () => {
      calls += 1;
      expect((await call("POST", `/runs/${runId}/pause`)).body.control).toBe("PAUSE_REQUESTED");
      return response();
    });
    const paused = (await call("GET", `/runs/${runId}`)).body;
    expect(paused).toMatchObject({ lifecycle: "OPEN", control: "PAUSED", failure: null });
    expect(paused.steps[0]).toMatchObject({ status: "SUCCEEDED", acceptedOutput: { content: "answer" } });

    expect((await call("POST", `/runs/${runId}/resume`)).status).toBe(200);
    await work(runId, async () => { throw new Error("no model call expected"); });
    expect((await call("GET", `/runs/${runId}`)).body.lifecycle).toBe("SUCCEEDED");
    expect(calls).toBe(1);
  });

  it("keeps the evidence of a reference source step that was claimed before the pause", async () => {
    const runId = await start([{ key: "search-aws", handler: "select-aws-sources" }, { key: "finalize", handler: "finalize" }]);
    await work(runId, async () => response(), {
      async hit(boundary) { if (boundary === "before-operation") await call("POST", `/runs/${runId}/pause`); },
    });
    expect((await call("GET", `/runs/${runId}`)).body).toMatchObject({ lifecycle: "OPEN", control: "PAUSED", failure: null });
    expect((await call("GET", `/runs/${runId}/sources`)).body.sources.length).toBeGreaterThan(0);
  });

  it("completes an external write that was claimed before the pause", async () => {
    const runId = await start([publishStep]);
    await work(runId, async () => response(), {
      async hit(boundary) { if (boundary === "before-operation") await call("POST", `/runs/${runId}/pause`); },
    });
    expect((await call("GET", `/runs/${runId}`)).body).toMatchObject({ lifecycle: "SUCCEEDED", failure: null });
    expect((await call("GET", `/runs/${runId}/tool-executions`)).body.executions).toMatchObject([{ invocationStatus: "SUCCEEDED" }]);
  });

  it("still discards the response when the run was cancelled", async () => {
    const runId = await start([agentStep()]);
    await work(runId, async () => { await call("POST", `/runs/${runId}/cancel`); return response(); });
    expect((await call("GET", `/runs/${runId}`)).body.lifecycle).toBe("CANCELLED");
    expect((await call("GET", `/runs/${runId}/usage`)).body.usage).toMatchObject([{ inputTokens: 1_000_000 }]);
  });
});

describe("cost budgets", () => {
  it("charges the requested model's price when the provider reports a dated model id", async () => {
    const runId = await start([agentStep()], { maxCostUsd: 0.01 });
    await work(runId, async () => response({ resolvedModel: "model-x-2026-01-01" }));
    expect((await call("GET", `/runs/${runId}`)).body.lifecycle).toBe("BUDGET_EXCEEDED");
    const usage = (await call("GET", `/runs/${runId}/usage`)).body;
    expect(usage.usage[0].model).toBe("model-x-2026-01-01");
    expect(usage.summary.budget).toMatchObject({ costUsd: 2, unpricedCalls: 0 });
  });
});

describe("cost budgets and calls without usage", () => {
  const cheap = { provenance: "reported", inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, reasoningTokens: null, raw: {} } as const;

  for (const [name, error] of [
    ["was rejected", new ProviderError("busy", "TRANSIENT", "PROVIDER_BUSY", 503)],
    ["timed out", new ProviderError("slow", "TIMEOUT", "PROVIDER_TIMEOUT", null, null, true)],
  ] as const) {
    it(`retries within the budget after a call that ${name}`, async () => {
      const runId = await start([agentStep()], { maxCostUsd: 0.01, retryPolicy: { maxAttempts: 3, initialBackoffMs: 0, multiplier: 1, maxBackoffMs: 0 } });
      await work(runId, async () => { throw error; });
      await database.query("UPDATE workflow_steps SET next_attempt_at = now() - interval '1 second' WHERE run_id = $1", [runId]);
      await repairScheduling(database, 10_000);
      await work(runId, async () => response({ usage: cheap }));
      expect((await call("GET", `/runs/${runId}`)).body.lifecycle).toBe("SUCCEEDED");
      expect((await call("GET", `/runs/${runId}/usage`)).body.summary.budget).toMatchObject({ unreportedCalls: 1, unpricedCalls: 0 });
    });
  }

  it("stops when a provider answers without reporting usage", async () => {
    const runId = await start([agentStep()], { maxCostUsd: 0.01 });
    await work(runId, async () => response({ usage: { ...cheap, provenance: "unknown", inputTokens: null, outputTokens: null } }));
    expect((await call("GET", `/runs/${runId}`)).body.lifecycle).toBe("BUDGET_EXCEEDED");
  });
});

describe("unusable model responses", () => {
  for (const [finishReason, code] of [["length", "MODEL_OUTPUT_TRUNCATED"], ["content_filter", "MODEL_OUTPUT_FILTERED"]] as const) {
    it(`fails the step and records the bill when output ends with ${finishReason}`, async () => {
      const runId = await start([agentStep()]);
      await work(runId, async () => response({ text: "half an ans", finishReason }));
      expect((await call("GET", `/runs/${runId}`)).body).toMatchObject({ lifecycle: "FAILED", failure: { code } });
      expect((await call("GET", `/runs/${runId}/usage`)).body.usage).toMatchObject([{ provenance: "reported", inputTokens: 1_000_000 }]);
    });
  }

  it("records the bill when the response breaks the tool-call contract", async () => {
    const runId = await start([agentStep()]);
    const toolCalls = ["a", "b"].map((id) => ({ id, name: "read-source", arguments: {} }));
    await work(runId, async () => response({ toolCalls, finishReason: "tool_calls" }));
    expect((await call("GET", `/runs/${runId}`)).body).toMatchObject({ lifecycle: "FAILED", failure: { code: "MULTIPLE_TOOL_CALLS_UNSUPPORTED" } });
    expect((await call("GET", `/runs/${runId}/usage`)).body.usage).toMatchObject([{ provenance: "reported", outputTokens: 1_000_000 }]);
  });
});

describe("concurrent run creation", () => {
  it("answers every simultaneous request for one creation key with the same run", async () => {
    const workflowVersionId = await publish([{ key: "finalize", handler: "finalize" }]);
    for (let round = 0; round < 5; round += 1) {
      const creationKey = `race-${round}`;
      const all = await Promise.all(Array.from({ length: 8 }, () => call("POST", "/runs", { workflowVersionId, input: {}, creationKey })));
      expect(all.map((result) => result.status)).toEqual(Array(8).fill(201));
      expect(new Set(all.map((result) => result.body.id)).size).toBe(1);
    }
  });
});

describe("reconciliation", () => {
  it("parks an unsafe write after a connection error and records which operator resolved it", async () => {
    for (const decision of [{ resolution: "FAIL_FINAL" }, { resolution: "CONFIRM_SUCCEEDED", receiverId: "r-1", receipt: { ok: true } }]) {
      const runId = await start([publishStep]);
      await work(runId, async () => response(), {
        hit(boundary) { if (boundary === "after-receiver-commit") throw Object.assign(new Error("lost response"), { code: "ECONNRESET" }); },
      });
      // A connection error is normally retried. After an unsafe write it must wait for an operator instead.
      const { executions } = (await call("GET", `/runs/${runId}/tool-executions`)).body;
      expect(executions).toMatchObject([{ invocationStatus: "UNKNOWN" }]);
      const execution = executions[0];
      expect((await call("POST", `/tool-executions/${execution.id}/reconcile`, decision)).status).toBe(200);
      const events = (await call("GET", `/runs/${runId}/history`)).body.events as Array<{ type: string; payload: Record<string, unknown> }>;
      expect(events.find((event) => event.type.startsWith("EFFECT_RECONCILED"))?.payload.reconciledBy).toBe(owner);
    }
  });
});

describe("response cache", () => {
  it("never answers one tenant from another tenant's identical request", async () => {
    const calls: string[] = [];
    const runAs = async (as: string, workflowVersionId: string) => {
      const run = await call("POST", "/runs", { workflowVersionId, input: { topic: "shared question" } }, as);
      await work(run.body.id, async () => { calls.push(as); return response(); });
    };
    const mine = await publish([agentStep()], { cacheScope: "version" });
    const theirs = await publish([agentStep()], { cacheScope: "version" }, otherToken);
    await runAs(token, mine);
    await runAs(token, mine);
    expect(calls).toEqual([token]);
    await runAs(otherToken, theirs);
    expect(calls).toEqual([token, otherToken]);
  });
});

describe("losing the lease", () => {
  /** A model that answers only when it is told to stop. */
  const untilAborted: LLMProvider["execute"] = (_request, context) => new Promise((_resolve, reject) => {
    context.signal!.addEventListener("abort", () => reject(new ProviderError("aborted", "TIMEOUT", "ABORTED", null, null, true)), { once: true });
  });

  it("stops the model call as soon as a renewal is refused, and leaves the step to its new owner", async () => {
    const runId = await start([agentStep()]);
    const startedAt = Date.now();
    const result = await work(runId, async (request, context) => {
      // Another worker takes the step over while the model is thinking.
      await database.query("UPDATE workflow_steps SET lease_owner = 'other', lease_epoch = lease_epoch + 1 WHERE run_id = $1", [runId]);
      return untilAborted(request, context);
    }, undefined, { heartbeatMs: 50 });
    expect(result).toEqual({ skipped: false, leaseLost: true });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect((await call("GET", `/runs/${runId}`)).body).toMatchObject({ lifecycle: "OPEN", steps: [{ status: "RUNNING", leaseOwner: "other" }] });
  });

  it("stops when no renewal can be confirmed before the lease runs out", async () => {
    const runId = await start([agentStep()]);
    // Renewals never answer, as across a network partition.
    const partitioned = new Proxy(database, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (name !== "query") return typeof value === "function" ? value.bind(target) : value;
        return (text: string, values: unknown[]) => text.includes("SET lease_expires_at = now()")
          ? new Promise(() => undefined) : target.query(text, values);
      },
    }) as Database;
    const startedAt = Date.now();
    expect(await work(runId, untilAborted, undefined, { leaseMs: 1_000, heartbeatMs: 100, db: partitioned })).toEqual({ skipped: false, leaseLost: true });
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });
});

describe("tool time limit", () => {
  it("retries the attempt when an agent tool hangs", async () => {
    const runId = await start([agentStep({ allowedTools: ["hang"] })]);
    const tools = new ToolRegistry().register({
      name: "hang", version: "1", description: "Never answers", effectClass: "PURE", timeoutMs: 50,
      providerSchema: { type: "object" }, inputSchema: z.object({}), outputSchema: z.object({}),
      execute: () => new Promise<never>(() => undefined),
    });
    const result = await work(runId, async () => response({ text: "", toolCalls: [{ id: "a", name: "hang", arguments: {} }], finishReason: "tool_calls" }),
      undefined, { tools });
    expect(result).toMatchObject({ failed: true, failure: { code: "ATTEMPT_TIMEOUT", retryable: true }, settlement: { retryScheduled: true } });
  });
});
