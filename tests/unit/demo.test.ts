import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  DemoUsageError, crashAfterLlmResponse, crashAfterReceiverCommit, demoEnvironment, demoOwnerId, demoToken,
  failureClassFaults, parseDemoArgs, runAWorkerPlans, usesRunA, workerEnvironment, type DemoOptions,
} from "../../apps/demo/src/options.js";
import { parseFaultPlan } from "../../packages/evaluation/src/process-hooks.js";
import { loadConfig } from "../../packages/config/src/index.js";

const parse = (...argv: string[]) => parseDemoArgs(argv, {}) as DemoOptions;

describe("demo options", () => {
  it("defaults to every act, interactive, offline, on its own ports and database", () => {
    const options = parse();
    expect([...options.acts]).toEqual([1, 2, 3, 4]);
    expect(options).toMatchObject({ auto: false, keepData: false, live: false, apiPort: 3200, webPort: 4200 });
    expect(new URL(options.databaseUrl).pathname).toBe("/agentflow_demo");
    expect(options.redisUrl).toBe("redis://localhost:6379/2");
  });

  it("parses flags and act lists", () => {
    const options = parse("--auto", "--keep-data", "--live", "--acts", "3,1");
    expect(options).toMatchObject({ auto: true, keepData: true, live: true });
    expect([...options.acts].sort()).toEqual([1, 3]);
    expect([...parse("--acts=4").acts]).toEqual([4]);
    expect(parseDemoArgs(["--help"])).toBe("help");
  });

  it("rejects bad input instead of guessing", () => {
    expect(() => parse("--acts", "5")).toThrow(DemoUsageError);
    expect(() => parse("--acts")).toThrow(DemoUsageError);
    expect(() => parse("--fast")).toThrow(DemoUsageError);
    // The demo truncates its database: never one that isn't a *_demo database.
    expect(() => parseDemoArgs([], { DEMO_DATABASE_URL: "postgresql://a:b@localhost:5432/agentflow" })).toThrow(/_demo/);
  });
});

describe("demo fault plans", () => {
  it("are valid worker fault plans", () => {
    const all = [crashAfterLlmResponse, crashAfterReceiverCommit, ...failureClassFaults];
    expect(parseFaultPlan(JSON.stringify(all))).toEqual(all);
  });

  it("queue one crash per selected act for Run A and always end with a clean worker", () => {
    expect(runAWorkerPlans(new Set([1, 2, 3, 4]))).toEqual([[crashAfterLlmResponse], [crashAfterReceiverCommit], []]);
    expect(runAWorkerPlans(new Set([3]))).toEqual([[crashAfterReceiverCommit], []]);
    expect(runAWorkerPlans(new Set([2]))).toEqual([[]]);
    expect(usesRunA(new Set([4]))).toBe(false);
  });

  it("keep Act 4's retries within the step's three attempts", () => {
    const transient = failureClassFaults.find((fault) => fault.action === "transient-error");
    expect((transient?.repeat ?? 1) + 1).toBeLessThanOrEqual(3);
  });
});

describe("demo environment", () => {
  const base = { GEMINI_API_KEY: "real-key", GROQ_API_KEY: "real-key", AGENTFLOW_FAULT_PLAN: "[]", PATH: "/bin" };

  it("is offline by default: provider keys are blanked so .env cannot restore them", () => {
    const env = demoEnvironment(parse(), base);
    expect(env.GEMINI_API_KEY).toBe("");
    expect(env.GROQ_API_KEY).toBe("");
    expect(env.AGENTFLOW_FAULT_PLAN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(demoEnvironment(parse("--live"), base).GEMINI_API_KEY).toBe("real-key");
  });

  it("binds the API to localhost, uses its own data, and owns runs as the dashboard account", () => {
    const env = demoEnvironment(parse(), base);
    expect(env).toMatchObject({ API_HOST: "127.0.0.1", API_PORT: "3200", REDIS_URL: "redis://localhost:6379/2", AGENTFLOW_WEB_URL: "http://localhost:4200" });
    const [credential] = JSON.parse(env.AGENTFLOW_AUTH_CREDENTIALS!) as Array<{ id: string; tokenHash: string; roles: string[] }>;
    expect(credential).toEqual({
      id: demoOwnerId,
      tokenHash: createHash("sha256").update(demoToken).digest("hex"),
      roles: ["research-reviewer", "operator"],
    });
  });

  it("produces a configuration the runtime accepts (heartbeat shorter than the lease)", () => {
    const config = loadConfig(demoEnvironment(parse(), {}));
    expect(config.API_HOST).toBe("127.0.0.1");
    expect(config.GEMINI_API_KEY).toBeUndefined();
    expect(config.LEASE_HEARTBEAT_MS).toBeLessThan(config.OPERATION_LEASE_MS);
  });

  it("gives each worker its id and, only when it has faults, a fault plan", () => {
    const env = demoEnvironment(parse(), {});
    expect(workerEnvironment(env, [], "w1")).not.toHaveProperty("AGENTFLOW_FAULT_PLAN");
    expect(JSON.parse(workerEnvironment(env, [crashAfterLlmResponse], "w2").AGENTFLOW_FAULT_PLAN!)).toEqual([crashAfterLlmResponse]);
    expect(workerEnvironment(env, [], "w3").WORKER_ID).toBe("w3");
  });
});

describe("API_HOST", () => {
  it("is optional and empty means unset", () => {
    expect(loadConfig({}).API_HOST).toBeUndefined();
    expect(loadConfig({ API_HOST: "" }).API_HOST).toBeUndefined();
    expect(loadConfig({ API_HOST: "0.0.0.0" }).API_HOST).toBe("0.0.0.0");
  });
});
