// Organisations, projects and environments (ARCHITECTURE.md, Decision 2): every tenant-owned row
// carries its tenant, takes it from its parent, and keeps it. Also the backfill of older databases.
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, type Database } from "../../packages/db/src/index.ts";
import {
  createRun, createWorkflow, createWorkflowVersion, getRun, listWorkflows, personalTenant,
} from "../../packages/runtime/src/index.ts";
import { defaultWorkflowDefinition } from "../../packages/shared/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);

/** Tables that hold no tenant's data, or are the tenancy itself. Anything else must carry a tenant. */
const untenanted = [
  "agentflow_migrations", "organizations", "projects", "environments",
  "web_users", "web_sessions", "web_identities", "account_tokens", // people, who may belong to several
  "memberships", "invitations", // belong to an organisation, not to one environment
  "worker_heartbeats", "research_sources", // the installation's own
  "audit_log", // a sign-in that named no known user has no tenant
  "controlled_publication_effects", // the evaluation's receiver, not part of the engine
];

let database: Database;
beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
});
afterAll(() => database?.end());

const tenantTables = async (target: Database) => (await target.query<{ name: string }>(
  `SELECT table_name AS name FROM information_schema.tables
   WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> ALL($1) ORDER BY 1`, [untenanted],
)).rows.map((row) => row.name);

describe("tenancy schema", () => {
  it("gives every table a tenant that is required, taken from the parent and immutable", async () => {
    const tables = await tenantTables(database);
    expect(tables).toContain("workflow_runs");
    for (const table of tables) {
      const columns = await database.query(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 AND column_name IN ('org_id', 'environment_id') AND is_nullable = 'NO'`, [table]);
      const triggers = (await database.query<{ name: string }>(
        "SELECT tgname AS name FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal AND tgenabled = 'O'", [table],
      )).rows.map((row) => row.name);
      expect([table, columns.rowCount]).toEqual([table, 2]);
      expect([table, triggers]).toEqual([table, expect.arrayContaining([
        table === "workflows" ? "workflow_tenant" : "tenant_from_parent", "tenant_immutable",
      ])]);
    }
  });

  it("gives a principal one environment, however many requests ask for it first", async () => {
    const tenants = await Promise.all(Array.from({ length: 10 }, () => personalTenant(database, `first-${suffix}`)));
    expect(new Set(tenants.map((tenant) => `${tenant.orgId}/${tenant.environmentId}`)).size).toBe(1);
    expect(await personalTenant(database, `second-${suffix}`)).not.toEqual(tenants[0]);
  });

  it("ignores a tenant named by a child row and refuses to move one", async () => {
    const [mine, other] = [await personalTenant(database, `mine-${suffix}`), await personalTenant(database, `other-${suffix}`)];
    const workflow = await createWorkflow(database, mine, { name: `stamped-${suffix}`, description: "", ownerId: `mine-${suffix}` });
    const version = await createWorkflowVersion(database, mine, workflow.id, 1, defaultWorkflowDefinition);
    const run = await createRun(database, mine, { workflowVersionId: version.id, input: {}, startedBy: `mine-${suffix}` });

    const forged = await database.query(
      `INSERT INTO audit_events (id, run_id, sequence, type, org_id, environment_id) VALUES ($1, $2, 99, 'FORGED', $3, $4)
       RETURNING org_id AS "orgId", environment_id AS "environmentId"`, [randomUUID(), run.id, other.orgId, other.environmentId]);
    expect(forged.rows[0]).toEqual(mine);

    for (const [table, id] of [["workflows", workflow.id], ["workflow_runs", run.id]] as const) {
      await expect(database.query(`UPDATE ${table} SET environment_id = $1, org_id = $2 WHERE id = $3`, [other.environmentId, other.orgId, id]))
        .rejects.toMatchObject({ constraint: "tenant_immutable" });
    }
    await expect(getRun(database, other, run.id)).rejects.toThrow("Run not found");
  });
});

describe("tenancy backfill", () => {
  const name = `agentflow_backfill_${suffix}_test`;
  let old: Database;
  const owners = ["alice", "bob", "legacy-unassigned"];
  const runs: Record<string, string> = {};

  beforeAll(async () => {
    await database.query(`CREATE DATABASE ${name}`);
    const url = new URL(databaseUrl);
    url.pathname = `/${name}`;
    old = createDatabase(url.toString());
    // The schema as M1 left it, recorded the way migrate() records it.
    const directory = fileURLToPath(new URL("../../packages/db/migrations", import.meta.url));
    await old.query("CREATE TABLE agentflow_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const file of (await readdir(directory)).filter((entry) => entry.endsWith(".sql") && entry < "0020").sort()) {
      await old.query(await readFile(`${directory}/${file}`, "utf8"));
      await old.query("INSERT INTO agentflow_migrations (name) VALUES ($1)", [file]);
    }
    await old.query(
      `INSERT INTO research_sources (id, corpus_version, vendor, category, title, publisher, source_url, retrieved_at, excerpt, content_hash)
       VALUES ('s', 'v', 'AWS', 'PRICING', 't', 'p', 'u', now(), 'e', repeat('a', 64))`);
    for (const owner of owners) {
      const [workflow, version, run, step, attempt, operation, call] = Array.from({ length: 7 }, () => randomUUID());
      runs[owner] = run!;
      await old.query("INSERT INTO workflows (id, name, owner_id) VALUES ($1, 'same name', $2)", [workflow, owner]);
      await old.query("INSERT INTO workflow_versions (id, workflow_id, version, definition_json, definition_hash) VALUES ($1, $2, 1, $3, 'h')",
        [version, workflow, JSON.stringify(defaultWorkflowDefinition)]);
      await old.query(`INSERT INTO workflow_runs (id, workflow_version_id, input_json, input_hash, lifecycle, deadline_at) VALUES ($1, $2, '{}', 'h', 'SUCCEEDED', now())`, [run, version]);
      await old.query(`INSERT INTO workflow_steps (id, run_id, node_key, position, kind, handler, status, input_json) VALUES ($1, $2, 'k', 0, 'DETERMINISTIC', 'h', 'SUCCEEDED', '{}')`, [step, run]);
      await old.query(`INSERT INTO step_attempts (id, step_id, attempt_no, epoch, worker_id, status, deadline_at) VALUES ($1, $2, 1, 1, 'w', 'SUCCEEDED', now())`, [attempt, step]);
      await old.query(`INSERT INTO audit_events (id, run_id, sequence, type) VALUES (gen_random_uuid(), $1, 1, 'RUN_CREATED')`, [run]);
      await old.query(`INSERT INTO harness_operations (id, run_id, step_id, ordinal, kind, turn, max_turns, status, request_hash) VALUES ($1, $2, $3, 0, 'LLM', 1, 1, 'SUCCEEDED', repeat('a', 64))`, [operation, run, step]);
      await old.query(`INSERT INTO provider_calls (id, harness_operation_id, step_id, attempt_id, call_no, provider, adapter_version, requested_model, status) VALUES ($1, $2, $3, $4, 1, 'p', '1', 'm', 'SUCCEEDED')`, [call, operation, step, attempt]);
      await old.query(`INSERT INTO usage_records (id, run_id, step_id, attempt_id, provider_call_id, provider, model, provenance) VALUES (gen_random_uuid(), $1, $2, $3, $4, 'p', 'm', 'reported')`, [run, step, attempt, call]);
      // These two refuse every update once written.
      await old.query(`INSERT INTO harness_replays (id, run_id, step_id, attempt_id, harness_operation_id, source_provider_call_id, provider, model, provenance) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'p', 'm', 'reported')`, [run, step, attempt, operation, call]);
      await old.query(`INSERT INTO run_source_evidence (run_id, step_id, source_id, ordinal, evidence_hash) VALUES ($1, $2, 's', 0, repeat('a', 64))`, [run, step]);
    }
    await migrate(old);
  }, 60_000);

  afterAll(async () => {
    await old?.end();
    await database.query(`DROP DATABASE IF EXISTS ${name}`);
  });

  /** Rows whose tenant is not that of the workflow above them, over every table that hangs off a run. */
  async function strays(): Promise<string[]> {
    const found: string[] = [];
    for (const table of await tenantTables(old)) {
      const link = (await old.query<{ name: string }>(
        `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name IN ('run_id', 'step_id')
         ORDER BY column_name LIMIT 1`, [table])).rows[0]?.name;
      if (!link) continue;
      const run = link === "run_id" ? "t.run_id" : "(SELECT run_id FROM workflow_steps WHERE id = t.step_id)";
      const wrong = await old.query(
        `SELECT 1 FROM ${table} t JOIN workflow_runs wr ON wr.id = ${run} JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
         JOIN workflows w ON w.id = wv.workflow_id
         WHERE (t.org_id, t.environment_id) IS DISTINCT FROM (w.org_id, w.environment_id)
            OR (wr.org_id, wr.environment_id) IS DISTINCT FROM (w.org_id, w.environment_id)`);
      if (wrong.rowCount !== 0) found.push(table);
    }
    return found;
  }

  it("gives each owner an organisation of their own that holds exactly their rows", async () => {
    expect(await strays()).toEqual([]);
    expect((await old.query("SELECT personal_owner_id AS owner FROM organizations ORDER BY 1")).rows.map((row) => row.owner)).toEqual(owners);
    for (const owner of owners) {
      const tenant = await personalTenant(old, owner);
      expect((await listWorkflows(old, tenant)).workflows).toHaveLength(1);
      for (const other of owners) {
        const read = getRun(old, tenant, runs[other]!);
        if (other === owner) await expect(read).resolves.toMatchObject({ id: runs[owner] });
        else await expect(read).rejects.toThrow("Run not found");
      }
    }
  });

  it("leaves the evidence tables immutable afterwards", async () => {
    for (const table of ["harness_replays", "run_source_evidence"]) {
      await expect(old.query(`UPDATE ${table} SET created_at = now()`)).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("accepts a workflow written by the previous version, which names no environment", async () => {
    const written = await old.query("INSERT INTO workflows (id, name, owner_id) VALUES (gen_random_uuid(), 'rolling', 'alice') RETURNING environment_id");
    expect(written.rows[0].environment_id).toBe((await personalTenant(old, "alice")).environmentId);
  });

  it("moves an unassigned workflow and everything under it when an operator assigns it, and no other", async () => {
    await old.query("UPDATE workflows SET owner_id = 'carol' WHERE owner_id = 'legacy-unassigned'");
    const carol = await personalTenant(old, "carol");
    await expect(getRun(old, carol, runs["legacy-unassigned"]!)).resolves.toMatchObject({ workflowName: "same name" });
    expect(await strays()).toEqual([]);
    await expect(old.query("UPDATE workflows SET owner_id = 'bob' WHERE owner_id = 'alice'")).rejects.toMatchObject({ code: "23514" });
    await expect(old.query(`UPDATE run_source_evidence SET ordinal = 5`)).rejects.toMatchObject({ code: "23514" });
  });
});
