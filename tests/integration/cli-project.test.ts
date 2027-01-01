// A developer's path with the packed CLI, in a project outside this repository and against a real API:
// init, deploy, dev (AUDIT.md D-07).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { AgentFlowClient } from "@agentflow/sdk";
import { Queue } from "bullmq";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/app.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { run } from "../../apps/cli/src/run.ts";
import { projectWithCli } from "../support/sdk-package.ts";
import { fakeIO } from "../unit/cli-helpers.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);
const owner = `cli-owner-${suffix}`;

let database: Database, queue: Queue, server: Server, client: AgentFlowClient;
let project: ReturnType<typeof projectWithCli>, bin: string, env: Record<string, string | undefined>;

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  queue = new Queue(`cli-${suffix}`, { connection: redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379") });
  server = createApp(database, queue, [{ id: owner, roles: ["operator"], tokenHash: createHash("sha256").update(owner).digest("hex") }],
    { requestsPerMinute: 100_000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  client = new AgentFlowClient({ baseUrl, token: owner });
  project = projectWithCli();
  bin = join(project.directory, "node_modules/@agentflow/cli/dist/agentflow.js");
  env = { ...process.env, AGENTFLOW_URL: baseUrl, AGENTFLOW_TOKEN: owner, AGENTFLOW_CONFIG: join(project.directory, "config.json") };
}, 180_000);
afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
  await queue?.close();
  await database?.end();
  project?.remove();
});

const start = (...args: string[]) => {
  const child = spawn(process.execPath, [bin, ...args], { cwd: project.directory, env, stdio: ["ignore", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { output.stdout += chunk; });
  child.stderr.on("data", (chunk) => { output.stderr += chunk; });
  return { child, output, exited: once(child, "close") };
};
const agentflow = async (...args: string[]) => {
  const { child, output, exited } = start(...args);
  await exited;
  return { code: child.exitCode, ...output };
};
const file = (name: string) => join(project.directory, name);
const edit = (from: string, to: string) => {
  const before = readFileSync(file("agentflow.ts"), "utf8");
  expect(before).toContain(from);
  writeFileSync(file("agentflow.ts"), before.replace(from, to));
};
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

it("packs compiled code without the private packages", () => {
  const installed = file("node_modules/@agentflow/cli");
  expect(readdirSync(installed).sort()).toEqual(["LICENSE", "README.md", "dist", "package.json"]);
  const { dependencies, bin: bins } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  expect(Object.keys(dependencies).sort()).toEqual(["@napi-rs/keyring", "commander", "zod"]);
  expect(bins).toEqual({ agentflow: "./dist/agentflow.js" });
  expect(project.run("npx --no-install agentflow --version").trim()).toBe("0.1.0");
}, 30_000);

it("creates a project that compiles, and publishes a workflow once per change", async () => {
  const created = await agentflow("init");
  expect(created, created.stderr).toMatchObject({ code: 0 });
  const modules = fileURLToPath(new URL("../../node_modules/", import.meta.url));
  project.run(`node "${modules}typescript/bin/tsc" -p . --typeRoots "${modules}@types"`);

  const deploy = async () => {
    const { code, stdout, stderr } = await agentflow("deploy", "--json");
    expect(code, stderr).toBe(0);
    return JSON.parse(stdout).workflows;
  };
  const [first] = await deploy();
  expect(first).toMatchObject({ name: "greeting", version: 1, created: true });
  expect(await deploy()).toEqual([{ ...first, created: false }]);
  edit('effectClass: "PURE",\n    // The input', 'effectClass: "REPEATABLE_READ",\n    // The input');
  expect(await deploy()).toMatchObject([{ workflowId: first.workflowId, version: 2, created: true }]);
}, 60_000);

it("does not hand the login to the project's code", async () => {
  writeFileSync(file("wrong.ts"), `import { defineWorkflow } from "@agentflow/sdk";
    const seen = Object.entries(process.env).filter(([, value]) => value === ${JSON.stringify(owner)}).map(([name]) => name);
    if (seen.length > 0) throw new Error("sees " + seen.join());
    export const workflow = defineWorkflow({ name: "environment" }).step({ handler: "environment", effectClass: "PURE", run: () => ({}) });`);
  const { code, stderr } = await agentflow("deploy", "--file", "wrong.ts");
  expect(code, stderr).toBe(0);
}, 30_000);

it("publishes nothing when one of the workflows is wrong", async () => {
  writeFileSync(file("wrong.ts"), `import { defineWorkflow } from "@agentflow/sdk";
    export const good = defineWorkflow({ name: "good-${suffix}" }).step({ handler: "a", effectClass: "PURE", run: () => ({}) });
    export const bad = defineWorkflow({ name: "bad-${suffix}" }).step({ handler: "Not A Handler", effectClass: "PURE", run: () => ({}) });`);
  expect(await agentflow("deploy", "--file", "wrong.ts")).toMatchObject({ code: 2, stderr: expect.stringContaining(`Workflow bad-${suffix}`) });
  writeFileSync(file("wrong.ts"), "export const nothing = 1;");
  expect(await agentflow("deploy", "--file", "wrong.ts")).toMatchObject({ code: 2, stderr: expect.stringContaining("exports no workflow") });
  writeFileSync(file("wrong.ts"), 'throw new Error("my mistake");');
  expect(await agentflow("deploy", "--file", "wrong.ts")).toMatchObject({ code: 2, stderr: expect.stringContaining("my mistake") });
  expect((await client.listWorkflows()).workflows.filter(({ name }) => name.endsWith(suffix))).toEqual([]);
}, 60_000);

it("runs the steps while you change them, then takes back its key", async () => {
  const newest = async () => {
    const { id } = (await client.listWorkflows()).workflows.find(({ name }) => name === "greeting")!;
    return (await client.getWorkflow(id)).versions.at(-1)!;
  };
  const greet = async () => {
    const run = await client.createRun({ workflowVersionId: (await newest()).id, input: { name: "Ada" } });
    return eventually(async () => {
      const now = await client.getRun(run.id);
      expect(now.lifecycle).not.toBe("OPEN");
      return now;
    }) as ReturnType<AgentFlowClient["getRun"]>;
  };
  const fake = fakeIO({ env, cwd: project.directory, entry: bin, now: Date.now });
  const done = run(["dev"], fake.io);
  const ready = (times: number) => eventually(() => expect(fake.stderr().split("takes steps for").length - 1, fake.stderr()).toBe(times));
  try {
    await ready(1);
    expect((await greet()).steps.at(-1)?.acceptedOutput).toEqual({ message: "Hello, Ada!", letters: 11 });

    // A mistake does not end it.
    edit("Hello, ${name}!", "Hello, ${name!");
    await eventually(() => expect(fake.stderr()).toContain("Waiting for a change"));
    edit("Hello, ${name!", "Goodbye, ${name}!");
    await ready(2);
    expect((await greet()).steps.at(-1)?.acceptedOutput).toEqual({ message: "Goodbye, Ada!", letters: 13 });

    // The project's StepError, which another copy of the SDK would take for an ordinary error and try again.
    edit('import { defineWorkflow }', 'import { defineWorkflow, StepError }');
    edit("run: ({ message }) => ({ message, letters: message.length })", 'run: (): object => { throw new StepError("no", { code: "NO_LETTERS", retryable: false }); }');
    await ready(3);
    const failed = await greet();
    expect(failed.publicStatus).toBe("FAILED");
    expect((await client.listRunAttempts(failed.id)).attempts.filter(({ stepKey }) => stepKey === "count-letters")).toHaveLength(1);

    const [key] = (await client.listApiKeys()).keys;
    expect(key).toMatchObject({ scopes: ["steps:execute"], revokedAt: null });
  } finally {
    fake.abort();
    expect(await done).toBe(0);
  }
  expect((await client.listApiKeys()).keys.filter(({ revokedAt }) => revokedAt === null)).toEqual([]);
  expect(fake.trapped()).toBe(0);
}, 90_000);

it("leaves no process behind when it is killed", async () => {
  const { child, output, exited } = start("dev");
  await eventually(() => expect(output.stderr).toContain("takes steps for"));
  const worker = Number(/-(\d+) takes steps for/.exec(output.stderr)![1]);
  expect(worker).not.toBe(child.pid);
  child.kill("SIGKILL");
  await exited;
  await eventually(() => expect(() => process.kill(worker, 0)).toThrow());
}, 30_000);

it("numbers versions itself, also for deployments at the same time", async () => {
  const { id } = await client.createWorkflow({ name: `versions-${suffix}` });
  const definition = (key: string) => ({ steps: [{ key, handler: "finalize" as const }] });
  const same = await Promise.all(Array.from({ length: 5 }, () => client.createWorkflowVersion(id, { definition: definition("a") })));
  expect(new Set(same.map((version) => version.id)).size).toBe(1);
  const different = await Promise.all(["b", "c", "d"].map((key) => client.createWorkflowVersion(id, { definition: definition(key) })));
  expect(different.map(({ version }) => version).sort()).toEqual([2, 3, 4]);
  const cached = { ...different.find(({ version }) => version === 4)!.definition, cacheScope: "off" } as ReturnType<typeof definition>;
  expect((await client.createWorkflowVersion(id, { definition: cached })).version).toBe(5);
  // Going back to an earlier definition means the version that has it.
  expect((await client.createWorkflowVersion(id, { definition: definition("a") })).id).toBe(same[0]!.id);
  await expect(client.createWorkflowVersion(id, { version: 5, definition: definition("e") })).rejects.toMatchObject({ status: 409 });
});
