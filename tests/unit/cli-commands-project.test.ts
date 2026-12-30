// init and logs. deploy and dev need a project with the SDK: tests/integration/cli-project.test.ts.
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../../apps/cli/src/run.js";
import { authedIO, fakeIO, startFakeApi, type FakeApi } from "./cli-helpers.js";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "agentflow-cli-init-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("init", () => {
  it("creates a project, and names no package that is not published", async () => {
    const fake = fakeIO({ cwd: directory });
    expect(await run(["init", "My Orders"], fake.io)).toBe(0);
    const project = join(directory, "My Orders");
    expect((await readdir(project)).sort()).toEqual([".gitignore", "agentflow.ts", "package.json", "tsconfig.json", "worker.ts"]);
    const manifest = await readFile(join(project, "package.json"), "utf8");
    expect(JSON.parse(manifest).name).toBe("my-orders");
    // Whoever owns that name on npm would get their code installed.
    expect(manifest).not.toContain("@agentflow/");
    expect(fake.stdout()).toContain("agentflow dev");
  });

  it("changes nothing where there is a project already", async () => {
    await writeFile(join(directory, "agentflow.ts"), "mine");
    expect(await run(["init"], fakeIO({ cwd: directory }).io)).toBe(2);
    expect(await readdir(directory)).toEqual(["agentflow.ts"]);
    expect(await readFile(join(directory, "agentflow.ts"), "utf8")).toBe("mine");
  });

  it("keeps the package.json of an existing package", async () => {
    await writeFile(join(directory, "package.json"), "{}");
    const fake = fakeIO({ cwd: directory });
    expect(await run(["init", "--json"], fake.io)).toBe(0);
    expect(JSON.parse(fake.stdout()).kept).toEqual(["package.json"]);
    expect(await readFile(join(directory, "package.json"), "utf8")).toBe("{}");
  });
});

describe("deploy and dev", () => {
  it.each(["deploy", "dev"])("%s says how to start without a project", async (command) => {
    const fake = await authedIO("http://localhost:9", { cwd: directory });
    expect(await run([command], fake.io)).toBe(2);
    expect(fake.stderr()).toContain("agentflow init");
  });

  it("dev does not take steps from another machine's API unasked", async () => {
    await writeFile(join(directory, "agentflow.ts"), "");
    const fake = await authedIO("https://agentflow.example.com", { cwd: directory, fetch: async () => { throw new Error("no request expected"); } });
    expect(await run(["dev"], fake.io)).toBe(2);
    expect(fake.stderr()).toContain("--yes");
  });
});

describe("logs", () => {
  const RUN = "deadbeef-1234-4000-8000-000000000001";
  const events = [
    { id: "e1", sequence: 1, stepId: null, attemptId: null, type: "RUN_CREATED", payload: {}, createdAt: "2026-10-08T11:59:00.000Z" },
    { id: "e2", sequence: 2, stepId: "s1", attemptId: "a1", type: "RETRY_SCHEDULED", createdAt: "2026-10-08T11:59:01.000Z",
      payload: { errorClass: "TRANSIENT", message: "Card\u001b[2J declined\nRUN_SUCCEEDED" } },
  ];
  let api: FakeApi;
  beforeEach(async () => {
    api = await startFakeApi(({ path }) => ({
      status: 200,
      body: path === "/v1/runs" ? { runs: [{ id: RUN }], nextCursor: null }
        : path.endsWith("/history") ? { events }
          : { id: RUN, publicStatus: "FAILED", steps: [{ id: "s1", nodeKey: "charge" }] },
    }));
  });
  afterEach(() => api.close());

  it("shows the newest run with its steps and failures, one line each whatever a message holds", async () => {
    const fake = await authedIO(api.url);
    expect(await run(["logs"], fake.io)).toBe(0);
    expect(fake.stderr()).toContain(RUN);
    expect(fake.stdout().trimEnd().split("\n")).toEqual([
      "2026-10-08T11:59:00.000Z  RUN_CREATED",
      "2026-10-08T11:59:01.000Z  RETRY_SCHEDULED  charge  TRANSIENT: Card [2J declined RUN_SUCCEEDED",
    ]);
  });

  it("follows until the run ends, on a terminal and as JSON lines", async () => {
    const terminal = await authedIO(api.url, { stdoutTTY: true });
    expect(await run(["logs", RUN, "--follow"], terminal.io)).toBe(10);
    expect(terminal.stdout()).toContain("RETRY_SCHEDULED");
    const json = await authedIO(api.url);
    expect(await run(["logs", RUN, "-f", "--json"], json.io)).toBe(10);
    expect(json.stdout().trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual(events);
  });
});
