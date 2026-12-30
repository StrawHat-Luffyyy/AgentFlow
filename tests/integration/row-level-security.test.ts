// Row-level security (AUDIT.md S-11, migration 0022): what the role that requests run as can reach.
// tenant-isolation.test.ts shows that the API relies on it.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, migrate, withTenantTransaction, withTransaction, type Database } from "../../packages/db/src/index.ts";
import {
  createRun, createWorkflow, createWorkflowVersion, personalTenant, type TenantScope,
} from "../../packages/runtime/src/index.ts";
import { defaultWorkflowDefinition } from "../../packages/shared/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const suffix = randomUUID().slice(0, 8);

let database: Database, mine: TenantScope, other: TenantScope, myRun: string, otherRun: string, tables: string[];

async function runOf(tenant: TenantScope, name: string): Promise<string> {
  const workflow = await createWorkflow(database, tenant, { name, description: "", ownerId: name });
  const version = await createWorkflowVersion(database, tenant, workflow.id, 1, defaultWorkflowDefinition);
  return (await createRun(database, tenant, { workflowVersionId: version.id, input: {}, startedBy: name })).id;
}

beforeAll(async () => {
  // One connection, so a role or tenant left behind by a transaction would show in the next query.
  database = createDatabase(databaseUrl, { poolMax: 1 });
  await migrate(database);
  mine = await personalTenant(database, `rls-mine-${suffix}`);
  other = await personalTenant(database, `rls-other-${suffix}`);
  myRun = await runOf(mine, `rls-mine-${suffix}`);
  otherRun = await runOf(other, `rls-other-${suffix}`);
  tables = (await database.query<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND column_name = 'environment_id' ORDER BY 1`)).rows.map((row) => row.name);
});
afterAll(() => database?.end());

describe("row-level security", () => {
  /** Limited by organisation: these have no environment_id. */
  const byOrganisation = ["invitations", "memberships", "organizations"];

  it("covers every table that carries a tenant, so a new one cannot be forgotten", async () => {
    const covered = (await database.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
       WHERE c.relrowsecurity AND p.polroles = ARRAY['agentflow_tenant'::regrole::oid] ORDER BY 1`)).rows.map((row) => row.name);
    expect(covered).toEqual([...tables, ...byOrganisation, "environments"].sort());
  });

  it("gives the role no way to delete, and nothing outside the tenant's own tables", async () => {
    const grants = (await database.query<{ name: string; privilege: string }>(
      `SELECT c.relname AS name, p.privilege FROM pg_class c
       CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES']) AS p(privilege)
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
         AND has_table_privilege('agentflow_tenant', c.oid, p.privilege)`)).rows;
    expect(new Set(grants.map((grant) => grant.privilege))).toEqual(new Set(["SELECT", "INSERT", "UPDATE"]));
    const readable = new Set(grants.map((grant) => grant.name));
    expect([...readable].filter((name) => !tables.includes(name)).sort()).toEqual([...byOrganisation, "environments", "research_sources"].sort());
    expect(grants.filter((grant) => ["audit_log", "audit_events"].includes(grant.name) && grant.privilege === "UPDATE")).toEqual([]);
    const role = await database.query("SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'agentflow_tenant'");
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: false }]);
  });

  it("shows a query without a tenant predicate only its own rows", async () => {
    await withTenantTransaction(database, mine.environmentId, async (transaction) => {
      for (const table of tables) {
        const seen = await transaction.query(`SELECT DISTINCT environment_id AS id FROM ${table}`);
        expect([table, seen.rows.filter((row) => row.id !== mine.environmentId)]).toEqual([table, []]);
      }
      expect((await transaction.query("SELECT id FROM workflow_runs")).rows).toEqual([{ id: myRun }]);
      expect((await transaction.query("SELECT id FROM environments")).rows).toEqual([{ id: mine.environmentId }]);
      expect((await transaction.query("SELECT id FROM organizations")).rows).toEqual([{ id: mine.orgId }]);
    });
  });

  it("cannot change or add another tenant's rows", async () => {
    await withTenantTransaction(database, mine.environmentId, async (transaction) => {
      expect((await transaction.query("UPDATE workflow_runs SET input_json = '{\"changed\": true}'")).rowCount).toBe(1);
    });
    expect((await database.query("SELECT input_json FROM workflow_runs WHERE id = $1", [otherRun])).rows).toEqual([{ input_json: {} }]);
    const insert = (environmentId: string) => withTenantTransaction(database, mine.environmentId, (transaction) => transaction.query(
      "INSERT INTO workflows (id, name, description, owner_id, environment_id) VALUES ($1, $2, '', 'x', $3)",
      [randomUUID(), `rls-insert-${randomUUID()}`, environmentId]));
    await expect(insert(other.environmentId)).rejects.toThrow();
    await expect(insert(mine.environmentId)).resolves.toMatchObject({ rowCount: 1 });
    // A child row takes its tenant from its parent, which this tenant cannot see.
    await expect(withTenantTransaction(database, mine.environmentId, (transaction) => transaction.query(
      "INSERT INTO audit_events (id, run_id, sequence, type) VALUES ($1, $2, 99, 'FORGED')", [randomUUID(), otherRun]))).rejects.toThrow();
  });

  it("sees nothing when no tenant was named", async () => {
    await withTransaction(database, async (transaction) => {
      await transaction.query("SET LOCAL ROLE agentflow_tenant");
      for (const table of tables) expect([table, (await transaction.query(`SELECT 1 FROM ${table}`)).rowCount]).toEqual([table, 0]);
    });
  });

  it("leaves neither the role nor the tenant on the connection, even after a failure", async () => {
    const state = async () => (await database.query(
      "SELECT current_user = session_user AS self, COALESCE(current_setting('agentflow.environment_id', true), '') AS tenant")).rows[0];
    await withTenantTransaction(database, mine.environmentId, (transaction) => transaction.query("SELECT 1"));
    expect(await state()).toEqual({ self: true, tenant: "" });
    await expect(withTenantTransaction(database, mine.environmentId, (transaction) => transaction.query("SELECT 1/0"))).rejects.toThrow();
    expect(await state()).toEqual({ self: true, tenant: "" });
    await expect(withTenantTransaction(database, "x'; RESET ROLE; --", async () => undefined)).rejects.toThrow("Invalid environment id");
  });
});
