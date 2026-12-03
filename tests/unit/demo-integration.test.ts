import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import { DEMO_TOKEN, listenWithRetry, parseSupervisorConfig } from "../../packages/evaluation/src/runner-config.js";

// These exercise the functions real-runner.ts and real-child.ts call, not copies of them.

const random = () => "random-token";
const demoArgs = ["--systems", "A1", "--scenarios", "DEMO"];

describe("real runner supervisor configuration", () => {
  it("defaults to port 3000 and the standard demo token for DEMO", () => {
    const config = parseSupervisorConfig(demoArgs, {}, ["DEMO"], random);
    expect(config).toMatchObject({ isDemo: true, apiPort: 3000, token: DEMO_TOKEN });
  });

  it("uses a free port and a random token outside DEMO", () => {
    const config = parseSupervisorConfig(["--scenarios", "E1"], {}, ["E1"], random);
    expect(config).toMatchObject({ isDemo: false, apiPort: 0, token: "random-token", isInteractive: false, approvalDelayMs: 0 });
  });

  it("detects DEMO from the parsed scenario list, not from a bare argv entry", () => {
    expect(parseSupervisorConfig(["--scenarios", "E0,DEMO"], {}, ["E0", "DEMO"], random).isDemo).toBe(true);
  });

  it("enables interactive approval for DEMO unless --non-interactive is given", () => {
    expect(parseSupervisorConfig(demoArgs, {}, ["DEMO"], random)).toMatchObject({ isInteractive: true, interactiveTimeoutMs: 120000 });
    expect(parseSupervisorConfig([...demoArgs, "--non-interactive"], {}, ["DEMO"], random).isInteractive).toBe(false);
    expect(parseSupervisorConfig(["--non-interactive", ...demoArgs], {}, ["DEMO"], random).isInteractive).toBe(false);
  });

  it("keeps a DEMO alive unless --no-keep-alive; other campaigns only with --keep-alive or AGENTFLOW_KEEP_ALIVE", () => {
    expect(parseSupervisorConfig(demoArgs, {}, ["DEMO"], random).keepAlive).toBe(true);
    expect(parseSupervisorConfig([...demoArgs, "--no-keep-alive"], {}, ["DEMO"], random).keepAlive).toBe(false);
    expect(parseSupervisorConfig(["--scenarios", "E1"], {}, ["E1"], random).keepAlive).toBe(false);
    expect(parseSupervisorConfig(["--scenarios", "E1", "--keep-alive"], {}, ["E1"], random).keepAlive).toBe(true);
    expect(parseSupervisorConfig(["--scenarios", "E1"], { AGENTFLOW_KEEP_ALIVE: "true" }, ["E1"], random).keepAlive).toBe(true);
  });

  it("lets env and flags override port, token and timeout, env first", () => {
    const flags = [...demoArgs, "--api-port", "3001", "--token", "custom-token-xyz", "--approval-timeout-ms", "30000"];
    expect(parseSupervisorConfig(flags, {}, ["DEMO"], random)).toMatchObject({
      apiPort: 3001, token: "custom-token-xyz", interactiveTimeoutMs: 30000,
    });
    expect(parseSupervisorConfig(flags, { AGENTFLOW_API_PORT: "3555", AGENTFLOW_DEMO_TOKEN: "env-token" }, ["DEMO"], random))
      .toMatchObject({ apiPort: 3555, token: "env-token" });
  });
});

describe("API bind retry (listenWithRetry)", () => {
  function listen(port: number): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
  }

  it("retries while the port is in use and binds once it is released", async () => {
    const blocker = await listen(0);
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    setTimeout(() => blocker.close(), 100);
    let attempts = 0;
    const server = await listenWithRetry(() => { attempts += 1; return listen(port); }, { attempts: 20, delayMs: 25 });
    const bound = server.address();
    expect(typeof bound === "object" && bound ? bound.port : 0).toBe(port);
    expect(attempts).toBeGreaterThanOrEqual(2);
    server.close();
  });

  it("gives up after the last attempt and rethrows EADDRINUSE", async () => {
    const blocker = await listen(0);
    const address = blocker.address();
    const port = typeof address === "object" && address ? address.port : 0;
    let attempts = 0;
    await expect(listenWithRetry(() => { attempts += 1; return listen(port); }, { attempts: 3, delayMs: 5 }))
      .rejects.toMatchObject({ code: "EADDRINUSE" });
    expect(attempts).toBe(3);
    blocker.close();
  });

  it("does not retry other errors", async () => {
    let attempts = 0;
    const failure = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(listenWithRetry(() => { attempts += 1; return Promise.reject(failure); }, { attempts: 5, delayMs: 5 }))
      .rejects.toBe(failure);
    expect(attempts).toBe(1);
  });
});
