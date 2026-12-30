import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, migrate, type Database } from "../../packages/db/src/index.ts";
import { auditLedger, duplicatesIn, nothingMissing } from "../../packages/evaluation/src/load/scenarios.js";
import { claimOperation, completeOperation, createRun, createWorkflow, createWorkflowVersion, personalTenant } from "../../packages/runtime/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");

let database: Database;
beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
});
beforeEach(async () => {
  await database.query("TRUNCATE workflows CASCADE");
  await database.query("TRUNCATE controlled_publication_effects");
});
afterAll(() => database?.end());

/** A run that finished properly and whose publication the receiver applied once. */
async function finishedRun(): Promise<{ id: string; key: string; stepId: string }> {
  const ownerId = "audited";
  const tenant = await personalTenant(database, ownerId);
  const workflow = await createWorkflow(database, tenant, { name: `audited-${randomUUID()}`, description: "", ownerId });
  const version = await createWorkflowVersion(database, tenant, workflow.id, 1, {
    steps: [{ key: "only", kind: "DETERMINISTIC", handler: "finalize" }],
  });
  const key = randomUUID();
  const run = await createRun(database, tenant, { workflowVersionId: version.id, input: { key }, startedBy: ownerId });
  const step = (await database.query<{ id: string }>("SELECT id FROM workflow_steps WHERE run_id = $1", [run.id])).rows[0]!;
  const operation = await claimOperation(
    database, { runId: run.id, operationId: step.id, workflowVersionId: version.id, dispatchGeneration: 1 }, "w1", 60_000,
  );
  await completeOperation(database, operation!, { done: true });
  await publish(key);
  return { id: run.id, key, stepId: step.id };
}

const publish = (key: string) => database.query(
  `INSERT INTO controlled_publication_effects (id, receiver_namespace, idempotency_key, request_hash, payload_json, receipt_json)
   VALUES ($1::uuid, 'test', $1::uuid::text, repeat('0', 64), $2, '{}')`,
  [randomUUID(), JSON.stringify({ source: { key } })],
);

// The crash campaign reports zeros. These show that the same queries report the failures when there are some.
describe("the load harness's audit", () => {
  it("finds nothing wrong with runs that finished once", async () => {
    const runs = [await finishedRun(), await finishedRun()];
    const audit = await auditLedger(database, runs.map((run) => run.id), true);
    expect(audit).toMatchObject({ accepted: 2, lost: 0, notSucceeded: 0, succeededRunsNeverPublished: 0 });
    expect(nothingMissing(audit)).toBe(true);
    expect(duplicatesIn(audit)).toBe(0);
  });

  it("counts accepted runs that are missing, unfinished or failed", async () => {
    const [unfinished, failed] = [await finishedRun(), await finishedRun()];
    await database.query("UPDATE workflow_runs SET lifecycle = 'OPEN' WHERE id = $1", [unfinished.id]);
    await database.query("UPDATE workflow_runs SET lifecycle = 'FAILED', failure_json = '{\"code\":\"BOOM\"}' WHERE id = $1", [failed.id]);
    expect(await auditLedger(database, [unfinished.id, failed.id, randomUUID()], true)).toMatchObject({
      accepted: 3, lost: 2, notSucceeded: 1, notSucceededReasons: { "FAILED: BOOM": 1 },
    });
  });

  it("counts each kind of duplicate commit", async () => {
    const run = await finishedRun();
    await database.query(
      `INSERT INTO step_attempts (id, step_id, attempt_no, epoch, worker_id, status, deadline_at)
       SELECT gen_random_uuid(), step_id, attempt_no + 1, epoch + 1, 'w2', 'SUCCEEDED', deadline_at FROM step_attempts WHERE step_id = $1`, [run.stepId]);
    await database.query(
      `INSERT INTO audit_events (id, run_id, sequence, step_id, type, payload_json)
       SELECT gen_random_uuid(), run_id, sequence + 100, step_id, type, payload_json FROM audit_events WHERE step_id = $1 AND type = 'OPERATION_SUCCEEDED'`, [run.stepId]);
    await database.query(
      `INSERT INTO checkpoints (id, run_id, revision, parent_id, workflow_version_id, cursor, reason, snapshot_json)
       SELECT gen_random_uuid(), run_id, revision + 100, id, workflow_version_id, cursor, reason, snapshot_json
       FROM checkpoints WHERE run_id = $1 ORDER BY revision DESC LIMIT 1`, [run.id]);
    await publish(run.key);
    const audit = await auditLedger(database, [run.id], true);
    expect(audit).toMatchObject({
      stepsWithTwoSucceededAttempts: 1, stepsWithTwoSuccessEvents: 1, runsWithWrongCheckpointCount: 1, publicationsAppliedTwice: 1,
    });
    expect(duplicatesIn(audit)).toBe(4);
  });

  it("notices a run that claims a publication the receiver never saw", async () => {
    const run = await finishedRun();
    await database.query("TRUNCATE controlled_publication_effects");
    const audit = await auditLedger(database, [run.id], true);
    expect(audit).toMatchObject({ succeededRunsNeverPublished: 1 });
    expect(nothingMissing(audit)).toBe(false);
  });
});
