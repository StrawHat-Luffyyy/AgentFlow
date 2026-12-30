import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, migrate, type Database } from "../../packages/db/src/index.ts";
import {
  createRun,
  createWorkflow,
  createWorkflowVersion,
  isTransientInfrastructureError,
  listRuns as listRunsIn,
  type ListRunsOptions,
  personalTenant,
} from "../../packages/runtime/src/index.ts";
import { runCursorPattern } from "../../packages/shared/src/contract.ts";
import { defaultWorkflowDefinition } from "../../packages/shared/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");

let database: Database;

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
});
beforeEach(() => database.query("TRUNCATE workflows CASCADE"));
afterAll(() => database?.end());

const listRuns = async ({ ownerId, ...options }: ListRunsOptions & { ownerId: string }) =>
  listRunsIn(database, await personalTenant(database, ownerId), options);

async function createVersions(ownerId: string, count: number): Promise<string[]> {
  const ids = [];
  const tenant = await personalTenant(database, ownerId);
  for (let index = 0; index < count; index += 1) {
    const workflow = await createWorkflow(database, tenant, { name: `w${index}`, description: "", ownerId });
    ids.push((await createWorkflowVersion(database, tenant, workflow.id, 1, defaultWorkflowDefinition)).id);
  }
  return ids;
}

/** Inserts bare runs directly: many are needed, and only their place in the list matters. */
async function insertRuns(versionId: string, count: number, lifecycle = "SUCCEEDED"): Promise<void> {
  // Ten runs share each creation time, so the order depends on the id as well.
  await database.query(
    `INSERT INTO workflow_runs (id, workflow_version_id, input_json, input_hash, lifecycle, deadline_at, created_at)
     SELECT gen_random_uuid(), $1, '{}', repeat('0', 64), $2, now(), date_trunc('hour', now()) - (n / 10) * interval '1.000001 second'
     FROM generate_series(1, $3) n`,
    [versionId, lifecycle, count],
  );
}

async function pageThrough(ownerId: string, limit: number, filters = {}): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page = await listRuns({ ownerId, limit, ...filters, ...(cursor === null ? {} : { cursor }) });
    if (page.nextCursor !== null) expect(page.nextCursor).toMatch(runCursorPattern);
    ids.push(...page.runs.map((run) => run.id));
    cursor = page.nextCursor;
  } while (cursor !== null);
  return ids;
}

describe("run listing", () => {
  it("pages by cursor through every run once, newest first, across workflows and lifecycles", async () => {
    const [first, second] = await createVersions("owner", 2);
    await insertRuns(first!, 60);
    await insertRuns(second!, 45, "FAILED");
    const expected = await database.query<{ id: string }>("SELECT id FROM workflow_runs ORDER BY created_at DESC, id DESC");
    const all = expected.rows.map((row) => row.id);

    expect(await pageThrough("owner", 7)).toEqual(all);
    expect(await pageThrough("owner", 35)).toEqual(all);
    // Exactly full pages: the last one must not promise another.
    expect((await listRuns({ ownerId: "owner", limit: 100, offset: 5 }))).toMatchObject({ nextCursor: null, total: 105, totalCapped: false });
    const offsetPage = await listRuns({ ownerId: "owner", limit: 10, offset: 20 });
    expect(offsetPage.runs.map((run) => run.id)).toEqual(all.slice(20, 30));

    const failed = await pageThrough("owner", 20, { statuses: ["FAILED"] });
    expect(failed).toHaveLength(45);
  });

  it("keeps a page stable while newer runs arrive", async () => {
    const [version] = await createVersions("owner", 1);
    await insertRuns(version!, 30);
    const page = await listRuns({ ownerId: "owner", limit: 10 });
    const before = await listRuns({ ownerId: "owner", limit: 10, cursor: page.nextCursor! });
    await createRun(database, await personalTenant(database, "owner"), { workflowVersionId: version!, input: {}, startedBy: "owner" });
    const after = await listRuns({ ownerId: "owner", limit: 10, cursor: page.nextCursor! });
    expect(after.runs.map((run) => run.id)).toEqual(before.runs.map((run) => run.id));
  });

  it("filters open runs by their public status", async () => {
    const [version] = await createVersions("owner", 1);
    await insertRuns(version!, 5);
    const run = await createRun(database, await personalTenant(database, "owner"), { workflowVersionId: version!, input: {}, startedBy: "owner" });
    const queued = await listRuns({ ownerId: "owner", statuses: ["QUEUED"] });
    expect(queued).toMatchObject({ total: 1, runs: [{ id: run.id, publicStatus: "QUEUED" }] });
    expect(await listRuns({ ownerId: "owner", statuses: ["RUNNING"] })).toMatchObject({ total: 0, runs: [] });
    expect(await listRuns({ ownerId: "owner", statuses: ["QUEUED", "SUCCEEDED"] })).toMatchObject({ total: 6 });
    await database.query("UPDATE workflow_steps SET status = 'RUNNING', lease_owner = 'w', lease_expires_at = now() WHERE run_id = $1", [run.id]);
    expect(await listRuns({ ownerId: "owner", statuses: ["RUNNING"] }))
      .toMatchObject({ total: 1, runs: [{ id: run.id, publicStatus: "RUNNING" }] });
  });

  it("never returns another tenant's runs, whichever cursor or workflow is given", async () => {
    const [mine] = await createVersions("owner", 1);
    const [theirs] = await createVersions("other", 1);
    await insertRuns(mine!, 3);
    await insertRuns(theirs!, 30);
    const own = new Set(await pageThrough("owner", 2));
    expect(own.size).toBe(3);
    const foreign = await listRuns({ ownerId: "other", limit: 10 });
    const page = await listRuns({ ownerId: "owner", limit: 100, cursor: foreign.nextCursor! });
    expect(page.runs.every((run) => own.has(run.id))).toBe(true);
    const newest = `${"9".repeat(16)}_${randomUUID()}`;
    expect((await listRuns({ ownerId: "owner", cursor: newest })).runs).toHaveLength(3);
    const workflow = await database.query<{ id: string }>("SELECT id FROM workflows WHERE owner_id = 'other'");
    expect(await listRuns({ ownerId: "owner", workflowId: workflow.rows[0]!.id })).toMatchObject({ total: 0, runs: [] });
  });

  it("stops counting at 10,000 and says so", async () => {
    const [version] = await createVersions("owner", 1);
    await insertRuns(version!, 10_000);
    expect(await listRuns({ ownerId: "owner", limit: 1 })).toMatchObject({ total: 10_000, totalCapped: false });
    await insertRuns(version!, 1, "FAILED");
    expect(await listRuns({ ownerId: "owner", limit: 1 })).toMatchObject({ total: 10_000, totalCapped: true });
  });
});

describe("lost connections", () => {
  it("survives PostgreSQL closing a connection that a transaction has checked out", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const client = await database.connect();
    try {
      const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      // Between two queries nothing awaits this connection: only an error listener keeps the process alive.
      expect(client.listenerCount("error")).toBeGreaterThan(0);
      const reported = new Promise((resolve) => client.once("error", resolve));
      await database.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]);
      await reported;
      const next = await client.query("SELECT 1").then(() => undefined, (error: unknown) => error);
      expect(next).toBeInstanceOf(Error);
    } finally {
      client.release(true);
      quiet.mockRestore();
    }
    expect((await database.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });
});

describe("database limits", () => {
  it("ends a statement, a lock wait and a wait for a connection that take too long, as transient failures", async () => {
    const limited = createDatabase(databaseUrl, { poolMax: 1, statementTimeoutMs: 400, lockTimeoutMs: 100, connectTimeoutMs: 200 });
    const [version] = await createVersions("owner", 1);
    const holder = await database.connect();
    try {
      const failure = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);
      const slow = await failure(limited.query("SELECT pg_sleep(5)"));
      expect(slow).toMatchObject({ code: "57014" });

      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workflow_versions WHERE id = $1 FOR UPDATE", [version]);
      const blocked = await failure(limited.query("SELECT 1 FROM workflow_versions WHERE id = $1 FOR UPDATE", [version]));
      expect(blocked).toMatchObject({ code: "55P03" });

      const only = await limited.connect();
      const starved = await failure(limited.query("SELECT 1"));
      only.release();
      for (const error of [slow, blocked, starved]) expect(isTransientInfrastructureError(error)).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await limited.end();
    }
  });
});
