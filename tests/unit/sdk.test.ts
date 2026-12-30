// The TypeScript SDK: its generated client, defineWorkflow and the worker (AUDIT.md D-04).
import { readFileSync } from "node:fs";
import { AgentFlowClient, AgentFlowError, defineWorkflow, StepError, type StepHandler } from "@agentflow/sdk";
import { Worker, type WorkerOptions } from "@agentflow/sdk/worker";
import { afterEach, describe, expect, it } from "vitest";
import { sdkSource } from "../../apps/api/src/openapi-sdk.ts";
import { openApiDocument } from "../../apps/api/src/openapi.ts";
import { operations, type Operation } from "../../packages/shared/src/contract.ts";
import { createWorkflowVersionSchema } from "../../packages/shared/src/index.ts";

type Answer = [status: number, body?: unknown, headers?: Record<string, string>];
interface Sent { method: string; url: string; headers: Record<string, string>; body: any }

/** A client whose requests go to `answer`. */
function clientWith(answer: (sent: Sent) => Answer | Promise<Answer>, options = {}) {
  const sent: Sent[] = [];
  const client = new AgentFlowClient({
    baseUrl: "http://api.test/", token: "af_key", ...options,
    fetch: async (url, init) => {
      const request = { method: init!.method!, url: String(url), headers: init!.headers as Record<string, string>, body: init!.body && JSON.parse(init!.body as string) };
      sent.push(request);
      const given = Promise.resolve(answer(request));
      const aborted = new Promise<never>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
      const [status, body = {}, headers = {}] = await Promise.race([given, aborted]);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
    },
  });
  return { client, sent };
}
const failureOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error("It did not fail"); }, (error: unknown) => error as AgentFlowError);

describe("the generated client", () => {
  it("is the one in the repository", () => {
    expect(readFileSync(new URL("../../packages/sdk/src/generated.ts", import.meta.url), "utf8").replaceAll("\r\n", "\n"),
      "packages/sdk/src/generated.ts is out of date. Run: pnpm openapi").toBe(sdkSource(openApiDocument()));
  });

  it("calls every operation of the contract by its method and path", async () => {
    for (const [name, { method, path, body, query }] of Object.entries(operations as Record<string, Operation>)) {
      const { client, sent } = clientWith(() => [200]);
      await (client as any)[name](...(path.includes("{id}") ? ["an-id"] : []), ...(query ? [{ a: 1 }] : body ? [{ b: 2 }] : []));
      expect(sent).toMatchObject([{ method: method.toUpperCase(), url: `http://api.test/v1${path.replace("{id}", "an-id")}${query ? "?a=1" : ""}`, ...(body ? { body: { b: 2 } } : {}) }]);
    }
  });

  it("stops at a schema keyword it does not know, instead of writing a type that is wrong", () => {
    const document = structuredClone(openApiDocument()) as any;
    document.components.schemas.Run.properties.input = { oneOf: [] };
    expect(() => sdkSource(document)).toThrow("oneOf");
  });
});

describe("a request", () => {
  it("carries the token, the environment and only the parameters that were given", async () => {
    const { client, sent } = clientWith(() => [200], { environmentId: "env" });
    await client.listRuns({ limit: 5, status: undefined, from: "2026-01-01T00:00:00Z" });
    expect(sent).toEqual([{
      method: "GET", url: "http://api.test/v1/runs?limit=5&from=2026-01-01T00%3A00%3A00Z", body: undefined,
      headers: { authorization: "Bearer af_key", "x-agentflow-environment": "env" },
    }]);
    await client.createRun({ workflowVersionId: "v", input: { a: 1 } });
    expect(sent[1]).toMatchObject({ body: { workflowVersionId: "v", input: { a: 1 } }, headers: { "content-type": "application/json" } });
  });

  it("explains a refusal", async () => {
    const { client } = clientWith(() => [400, {
      error: "VALIDATION_ERROR", requestId: "r1", details: [{ path: ["input", 0], message: "Required" }, { path: [], message: "Unknown field: x" }],
    }]);
    expect(await failureOf(client.getCaller())).toMatchObject({
      name: "AgentFlowError", status: 400, code: "VALIDATION_ERROR", requestId: "r1", message: "input.0: Required; input: Unknown field: x (400)",
    });
    const limited = clientWith(() => [429, { error: "RATE_LIMITED", message: "Too many requests" }, { "retry-after": "7" }]);
    expect(await failureOf(limited.client.getCaller())).toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 7_000 });
    const proxy = clientWith(() => [502, "<html>Bad gateway</html>"]);
    expect(await failureOf(proxy.client.getCaller())).toMatchObject({ status: 502, code: "HTTP_502", message: "Request failed (502)" });
  });

  it("tells no answer from a refusal, and an answer that is not from AgentFlow from a good one", async () => {
    const down = clientWith(() => { throw new TypeError("fetch failed"); });
    expect(await failureOf(down.client.getCaller())).toMatchObject({ status: 0, code: "UNREACHABLE", message: "AgentFlow API is unreachable" });
    const silent = clientWith(() => new Promise(() => {}), { timeoutMs: 20 });
    expect(await failureOf(silent.client.getCaller())).toMatchObject({ status: 0, message: "AgentFlow API did not answer in time" });
    const website = clientWith(() => [200, "<html></html>"]);
    expect(await failureOf(website.client.getCaller())).toMatchObject({ code: "INVALID_ANSWER" });
  });

  it("ends with the caller's own reason when the caller gives up", async () => {
    const { client } = clientWith(() => new Promise(() => {}));
    const reason = new Error("enough");
    const controller = new AbortController();
    const failure = failureOf(client.getCaller({ signal: controller.signal }));
    controller.abort(reason);
    expect(await failure).toBe(reason);
  });

  it("is not sent with an id that would change its path, or a body that JSON cannot hold", async () => {
    const { client, sent } = clientWith(() => [200]);
    for (const id of ["", "..", "a/b", "a?b"]) expect(await failureOf(client.cancelRun(id))).toBeInstanceOf(TypeError);
    expect(await failureOf(client.createRun({ workflowVersionId: "v", input: { n: 1n } }))).toBeInstanceOf(TypeError);
    expect(sent).toEqual([]);
  });
});

describe("defineWorkflow", () => {
  const run = () => ({});

  it("builds a definition the API accepts, and the handlers for it", () => {
    const workflow = defineWorkflow({ name: "orders", description: "d", cacheScope: "off" })
      .step({ handler: "order.total", key: "total", effectClass: "PURE", timeoutMs: 5_000, run })
      .approval({ key: "review", reviewerRole: "reviewer", expiresAfterMs: 60_000 })
      .builtIn({ key: "write", kind: "AGENT", handler: "agent", provider: "groq", model: "m", instructions: "i" })
      .step({ handler: "charge", effectClass: "UNSAFE_WRITE", run });
    expect(workflow.definition).toEqual({
      cacheScope: "off",
      steps: [
        { key: "total", kind: "REMOTE", handler: "order.total", effectClass: "PURE", timeoutMs: 5_000 },
        { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "reviewer", expiresAfterMs: 60_000 },
        { key: "write", kind: "AGENT", handler: "agent", provider: "groq", model: "m", instructions: "i" },
        { key: "charge", kind: "REMOTE", handler: "charge", effectClass: "UNSAFE_WRITE" },
      ],
    });
    expect(createWorkflowVersionSchema.parse({ version: 1, definition: workflow.definition }).definition.steps).toHaveLength(4);
    expect(Object.keys(workflow.handlers)).toEqual(["order.total", "charge"]);
  });

  it("leaves the workflow it extends as it was", () => {
    const base = defineWorkflow({ name: "base" }).step({ handler: "a", effectClass: "PURE", run });
    base.step({ handler: "b", effectClass: "PURE", run });
    expect(base.definition.steps).toHaveLength(1);
    expect(Object.keys(base.handlers)).toEqual(["a"]);
  });

  it("refuses one handler name for two functions, in a workflow and in a worker", () => {
    const one = defineWorkflow({ name: "one" }).step({ handler: "send", effectClass: "PURE", run });
    expect(one.step({ handler: "send", key: "again", effectClass: "PURE", run }).definition.steps).toHaveLength(2);
    expect(() => one.step({ handler: "send", key: "again", effectClass: "PURE", run: () => ({}) })).toThrow("Two different handlers are called send");
    const two = defineWorkflow({ name: "two" }).step({ handler: "send", effectClass: "PURE", run: () => ({}) });
    const { client } = clientWith(() => [200]);
    expect(() => new Worker({ client, workflows: [one, two] })).toThrow("send");
    expect(() => new Worker({ client })).toThrow("at least one handler");
  });
});

describe("the worker", () => {
  const step = {
    attemptId: "a1", runId: "r1", stepId: "s1", stepKey: "total", handler: "h", effectClass: "PURE", input: { n: 2 }, attemptNo: 1, maxAttempts: 3,
    idempotencyKey: "key", leaseMs: 1_000, leaseExpiresAt: "2026-01-01T00:00:00Z", deadlineAt: "2026-01-01T00:01:00Z",
  };
  const settled = (stepStatus = "SUCCEEDED") => [200, { attemptId: "a1", runId: "r1", stepStatus, nextAttemptAt: null }] as Answer;
  const refused = (status: number, error = "X") => [status, { error, message: "no" }] as Answer;
  let worker: Worker | undefined;
  afterEach(() => worker?.stop());

  /**
   * Runs a worker that is given `step` once. It stops when it asks for a second one, unless `idle` says
   * otherwise. `answer` decides everything but the claims.
   */
  async function work(handler: StepHandler, answer: (path: string, body: any, count: number) => Answer | Promise<Answer>, more: Partial<WorkerOptions> = {}, claims: Answer[] = [[200, { step }]]) {
    const counts: Record<string, number> = {};
    const queue = [...claims];
    const { client, sent } = clientWith(({ url, body }) => {
      const path = url.split("/").at(-1)!;
      counts[path] = (counts[path] ?? 0) + 1;
      if (path !== "claim") return answer(path, body, counts[path]);
      const next = queue.shift();
      if (!next) worker!.stop();
      return next ?? [200, { step: null }];
    });
    const lines: string[] = [];
    const log = (line: string) => { lines.push(line); };
    worker = new Worker({ client, handlers: { h: handler }, workerId: "w", pollMs: 1, leaseMs: 1_000, logger: { info: log, error: log }, ...more });
    await worker.run();
    return { sent, lines, of: (path: string) => sent.filter(({ url }) => url.endsWith(`/${path}`)).map(({ body }) => body) };
  }

  it("claims for its handlers, runs the step and records what it returned", async () => {
    let seen: unknown;
    const { sent, of, lines } = await work((input, context) => { seen = [input, context]; return { doubled: input.n * 2 }; }, () => settled());
    expect(seen).toMatchObject([{ n: 2 }, { attemptId: "a1", idempotencyKey: "key", attemptNo: 1, signal: { aborted: false } }]);
    expect(of("claim")[0]).toEqual({ workerId: "w", handlers: ["h"], leaseMs: 1_000 });
    expect(sent[1]).toMatchObject({ url: "http://api.test/v1/step-attempts/a1/complete", body: { output: { doubled: 4 } } });
    expect(lines).toContain("total attempt 1: SUCCEEDED");
  });

  it("renews the claim while the handler works", async () => {
    const { of } = await work(() => new Promise((resolve) => setTimeout(resolve, 170, {})), () => settled(), { leaseMs: 150 });
    expect(of("heartbeat").length).toBeGreaterThanOrEqual(2);
    expect(of("heartbeat")[0]).toEqual({ leaseMs: 150 });
  });

  it("stops the handler when the claim is lost, and reports nothing", async () => {
    const { of, lines } = await work(
      (_input, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))),
      () => refused(409, "CONFLICT"), { leaseMs: 60 },
    );
    expect([of("complete"), of("fail")]).toEqual([[], []]);
    expect(lines).toContain("total attempt 1 is no longer ours: no (409)");
  });

  it("does not take a heartbeat that failed for another reason as a lost claim", async () => {
    let aborted: boolean | undefined;
    const { of } = await work(
      async (_input, { signal }) => { await new Promise((resolve) => setTimeout(resolve, 100)); aborted = signal.aborted; return {}; },
      (path) => path === "heartbeat" ? refused(503) : settled(), { leaseMs: 60 },
    );
    expect(aborted).toBe(false);
    expect(of("complete")).toHaveLength(1);
  });

  it.each<[string, unknown, object]>([
    ["an error is worth another attempt, and says nothing about the effect", new Error("boom"), { message: "boom", retryable: true }],
    ["something that is not an error", "text", { message: "text", retryable: true }],
    ["an error without a message", new Error(""), { message: "Error", retryable: true }],
    ["a message PostgreSQL cannot store", new Error(`a\0b${"x".repeat(997)}\u{1f600}`), { message: `ab${"x".repeat(997)}\ufffd`, retryable: true }],
    ["a StepError says how it failed", new StepError("declined", { code: "DECLINED", retryable: false, effect: "NONE" }),
      { message: "declined", code: "DECLINED", retryable: false, effect: "NONE" }],
    ["a StepError may only ask for time", new StepError("busy", { retryAfterMs: 5_000 }), { message: "busy", retryable: true, retryAfterMs: 5_000 }],
  ])("reports a failure: %s", async (_name, thrown, expected) => {
    const { of } = await work(() => { throw thrown; }, () => settled("RETRY_WAIT"));
    expect(of("fail")).toEqual([expected]);
    expect(of("complete")).toEqual([]);
  });

  it("repeats a result until it is answered, but not one that was refused", async () => {
    const passing = [refused(503), refused(429), [502, "<html>"] as Answer];
    expect((await work(() => ({}), (_path, _body, count) => passing[count - 1] ?? settled())).of("complete")).toHaveLength(4);
    expect((await work(() => { throw new Error("x"); }, (_path, _body, count) => passing[count - 1] ?? settled())).of("fail")).toHaveLength(4);
    const refusal = await work(() => ({}), () => refused(409));
    expect([refusal.of("complete").length, refusal.of("fail").length]).toEqual([1, 0]);
  });

  it.each<[string, unknown, number]>([
    ["is refused", { text: "\0" }, 1],
    ["is not JSON", { n: 1n }, 0],
    ["is missing", undefined, 1],
  ])("fails the step for good when its output %s", async (_name, output, sentOutputs) => {
    const { of } = await work(() => output as object, (path) => path === "complete" ? refused(400, "VALIDATION_ERROR") : settled("FAILED"));
    expect(of("complete")).toHaveLength(sentOutputs);
    // Without an effect, so that an unsafe write waits for someone to look.
    expect(of("fail")).toEqual([{ code: "INVALID_OUTPUT", retryable: false, message: expect.stringContaining("The output cannot be recorded") }]);
  });

  it("goes on after a claim that failed, and gives up on one that will never work", async () => {
    const { of, lines } = await work(() => ({}), () => settled(), {}, [refused(503), refused(429), [200, { step }]]);
    expect(of("complete")).toHaveLength(1);
    expect(lines).toContain("Could not claim: no (503)");
    for (const status of [400, 401, 403]) {
      expect(await failureOf(work(() => ({}), () => settled(), {}, [refused(status)]))).toMatchObject({ status });
    }
  });

  it("finishes the step in hand when it is told to stop, and takes no other", async () => {
    const before = process.listenerCount("SIGTERM");
    const { of } = await work(async () => {
      process.emit("SIGTERM");
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { done: true };
    }, () => settled());
    expect([of("claim").length, of("complete")]).toEqual([1, [{ output: { done: true } }]]);
    expect(process.listenerCount("SIGTERM")).toBe(before);
  });

  it("does not wait out its pause when it is told to stop", async () => {
    const started = performance.now();
    setTimeout(() => worker!.stop(), 30);
    await work(() => ({}), () => settled(), { pollMs: 60_000 }, [[200, { step: null }]]);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("leaves the signals to a program that wants them", async () => {
    let listeners = -1;
    const before = process.listenerCount("SIGINT");
    await work(() => { listeners = process.listenerCount("SIGINT"); return {}; }, () => settled(), { handleSignals: false });
    expect(listeners).toBe(before);
  });
});
