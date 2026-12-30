import { randomUUID } from "node:crypto";
import { Queue } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingDeliveries } from "../../apps/api/src/deliveries.ts";
import { createOutboxDispatcher } from "../../apps/api/src/outbox.ts";
import { redisConnection } from "../../apps/api/src/redis.ts";
import { createDatabase, migrate, type Database } from "../../packages/db/src/index.ts";
import {
  claimOperation,
  completeOperation,
  createRun,
  createWorkflow,
  createWorkflowVersion,
  decideApproval,
  executeDeterministicOperation,
  getRunApprovals,
  getRun,
  personalTenant,
  repairScheduling,
  type TenantScope,
} from "../../packages/runtime/src/index.ts";
import { defaultWorkflowDefinition, operationDeliveryId, type WorkflowDefinition } from "../../packages/shared/src/index.ts";

const databaseUrl = process.env.TEST_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_test";
if (!/[-_]test$/.test(new URL(databaseUrl).pathname)) throw new Error("Integration tests need a database named *_test");
const connection = redisConnection(process.env.REDIS_URL ?? "redis://localhost:6379");
let tenant: TenantScope;

let database: Database;
let queue: Queue;

beforeAll(async () => {
  database = createDatabase(databaseUrl);
  await migrate(database);
  tenant = await personalTenant(database, "dispatch-repair");
  // A queue of its own: nothing consumes it, so jobs stay where a test puts them.
  queue = new Queue(`dispatch-repair-${randomUUID()}`, { connection });
  await queue.waitUntilReady();
});

beforeEach(async () => {
  await database.query("TRUNCATE workflows CASCADE");
  await queue.obliterate({ force: true });
});

afterAll(async () => {
  await queue?.obliterate({ force: true }).catch(() => undefined);
  await queue?.close();
  await database?.end();
});

async function createVersion(definition: WorkflowDefinition = defaultWorkflowDefinition): Promise<string> {
  const workflow = await createWorkflow(database, tenant, { name: "dispatch", description: "", ownerId: "dispatch-repair" });
  const version = await createWorkflowVersion(database, tenant, workflow.id, 1, definition);
  return version.id;
}

async function createRuns(count: number, options: { deadlineMs?: number; versionId?: string } = {}) {
  const workflowVersionId = options.versionId ?? await createVersion();
  const runs = [];
  for (let index = 0; index < count; index += 1) {
    runs.push(await createRun(database, tenant, { workflowVersionId, input: { index }, startedBy: "owner", deadlineMs: options.deadlineMs }));
  }
  return runs;
}

// Nothing takes jobs from the queue here, so it is allowed to hold more than workers have shown they need.
const dispatcher = () => createOutboxDispatcher(database, queue, 1_000, { minDepth: 200 });
const askQueue = { pendingDeliveries: (jobs: Parameters<typeof pendingDeliveries>[1]) => pendingDeliveries(queue, jobs, 1_000) };

async function ageDeliveries(): Promise<void> {
  await database.query(`UPDATE outbox SET published_at = published_at - interval '1 minute',
    delivery_checked_at = delivery_checked_at - interval '1 minute' WHERE published_at IS NOT NULL`);
}

/** Approvals are immutable by trigger, so moving their clock needs the trigger off. */
async function changeApprovalClock(assignment: string): Promise<void> {
  await database.query(`ALTER TABLE approvals DISABLE TRIGGER USER;
    UPDATE approvals SET ${assignment};
    ALTER TABLE approvals ENABLE TRIGGER USER`);
}

async function generations(): Promise<number[]> {
  const steps = await database.query<{ dispatch_generation: number }>(
    "SELECT dispatch_generation FROM workflow_steps ORDER BY created_at, id",
  );
  return steps.rows.map((row) => row.dispatch_generation);
}

describe("outbox dispatch", () => {
  it("publishes as much in one pass as the queue may hold", async () => {
    await createRuns(130);
    expect(await dispatcher().dispatchOnce()).toBe(130);
    expect(await queue.getWaitingCount()).toBe(130);
    const left = await database.query("SELECT 1 FROM outbox WHERE published_at IS NULL");
    expect(left.rowCount).toBe(0);
  }, 30_000);

  it("shares the backlog between dispatchers without publishing a row twice", async () => {
    await createRuns(60);
    const add = vi.spyOn(queue, "addBulk");
    try {
      const published = await Promise.all([dispatcher().dispatchOnce(), dispatcher().dispatchOnce(), dispatcher().dispatchOnce()]);
      expect(published.reduce((sum, count) => sum + count, 0)).toBe(60);
      expect(add.mock.calls.flatMap(([jobs]) => jobs)).toHaveLength(60);
    } finally {
      add.mockRestore();
    }
  }, 30_000);

  it("sets aside a row that can never be published, delivers the rows behind it, and replaces it", async () => {
    await createRuns(3);
    await database.query(
      `UPDATE outbox SET payload_json = '{"not":"a job"}'::jsonb, available_at = now() - interval '1 hour'
       WHERE id = (SELECT id FROM outbox ORDER BY created_at LIMIT 1)`,
    );
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await dispatcher().dispatchOnce()).toBe(2);
      expect(await dispatcher().dispatchOnce()).toBe(0);
    } finally {
      quiet.mockRestore();
    }
    const failed = await database.query("SELECT last_error FROM outbox WHERE failed_at IS NOT NULL");
    expect(failed.rowCount).toBe(1);

    expect(await repairScheduling(database, 60_000, askQueue)).toMatchObject({ recoveredDispatches: 1 });
    expect(await dispatcher().dispatchOnce()).toBe(1);
    expect(await queue.getWaitingCount()).toBe(3);
  }, 30_000);

  it("keeps rows for later when the queue refuses them", async () => {
    await createRuns(1);
    const add = vi.spyOn(queue, "addBulk").mockRejectedValue(new Error("queue refused"));
    try {
      await expect(dispatcher().dispatchOnce()).rejects.toThrow("queue refused");
      const row = await database.query(
        `SELECT failed_at, published_at, last_error, delivery_attempts, available_at > now() AS backed_off FROM outbox`,
      );
      expect(row.rows).toEqual([
        { failed_at: null, published_at: null, last_error: "queue refused", delivery_attempts: 1, backed_off: true },
      ]);
      // Not due yet, so a second pass leaves the queue alone.
      expect(await dispatcher().dispatchOnce()).toBe(0);
      expect(add).toHaveBeenCalledTimes(1);
    } finally {
      add.mockRestore();
    }
    await database.query("UPDATE outbox SET available_at = now()");
    expect(await dispatcher().dispatchOnce()).toBe(1);
  }, 30_000);
});

describe("lost-delivery recovery", () => {
  it("does not take a job that is waiting for a worker for a lost one", async () => {
    await createRuns(3);
    await dispatcher().dispatchOnce();
    await ageDeliveries();
    expect(await repairScheduling(database, 10_000, askQueue)).toMatchObject({ recoveredDispatches: 0, failedRepairs: 0 });
    expect(await generations()).toEqual([1, 1, 1]);
    const checked = await database.query("SELECT 1 FROM outbox WHERE delivery_checked_at IS NOT NULL");
    expect(checked.rowCount).toBe(3);

    // One job disappears, as after a Redis flush. Only that one is sent again.
    await ageDeliveries();
    const [lost] = await queue.getWaiting();
    await lost!.remove();
    expect(await repairScheduling(database, 10_000, askQueue)).toMatchObject({ recoveredDispatches: 1 });
    expect((await generations()).sort()).toEqual([1, 1, 2]);
  }, 30_000);

  it("recovers nothing while the queue cannot answer, except deliveries that were never published", async () => {
    const [published, missing] = await createRuns(2);
    await dispatcher().dispatchOnce();
    await ageDeliveries();
    await database.query("DELETE FROM outbox WHERE run_id = $1", [missing!.id]);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await repairScheduling(database, 10_000, {
        pendingDeliveries: () => Promise.reject(new Error("Redis is not connected")),
      })).toMatchObject({ recoveredDispatches: 1, failedRepairs: 0 });
    } finally {
      quiet.mockRestore();
    }
    const step = await database.query<{ dispatch_generation: number }>(
      "SELECT dispatch_generation FROM workflow_steps WHERE run_id = $1", [published!.id],
    );
    expect(step.rows[0]!.dispatch_generation).toBe(1);
  }, 30_000);

  it("counts a job as held only while a worker can still be about to claim it", async () => {
    const [run] = await createRuns(1);
    const step = run!.steps[0]!;
    const job = { runId: run!.id, operationId: step.id, workflowVersionId: run!.workflowVersionId, dispatchGeneration: 1 };
    await dispatcher().dispatchOnce();
    expect([...await pendingDeliveries(queue, [job], 1_000)]).toEqual([operationDeliveryId(job)]);
    expect([...await pendingDeliveries(queue, [{ ...job, dispatchGeneration: 2 }], 1_000)]).toEqual([]);
  });
});

describe("repair isolation", () => {
  it("repairs the other runs when one cannot be repaired", async () => {
    const runs = await createRuns(3);
    await database.query("UPDATE workflow_runs SET deadline_at = now() - interval '1 second'");
    await database.query(`
      CREATE OR REPLACE FUNCTION refuse_one_run() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = TG_ARGV[0]::uuid THEN RAISE EXCEPTION 'this run cannot be repaired'; END IF;
        RETURN NEW;
      END $$`);
    await database.query(`CREATE TRIGGER refuse_one_run BEFORE UPDATE ON workflow_runs
      FOR EACH ROW EXECUTE FUNCTION refuse_one_run('${runs[0]!.id}')`);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(await repairScheduling(database, 60_000)).toMatchObject({ timedOutRuns: 2, failedRepairs: 1 });
    } finally {
      quiet.mockRestore();
      await database.query("DROP TRIGGER refuse_one_run ON workflow_runs");
      await database.query("DROP FUNCTION refuse_one_run()");
    }
    expect(await repairScheduling(database, 60_000)).toMatchObject({ timedOutRuns: 1, failedRepairs: 0 });
  }, 30_000);
});

describe("approval waits and the run deadline", () => {
  const withApproval: WorkflowDefinition = {
    steps: [
      { key: "review", kind: "APPROVAL", handler: "approval", reviewerRole: "research-reviewer", expiresAfterMs: 3_600_000 },
      { key: "finalize", kind: "DETERMINISTIC", handler: "finalize" },
    ],
  };

  it("does not time a run out while a person decides, and gives the time back", async () => {
    const versionId = await createVersion(withApproval);
    const input = { workflowVersionId: versionId, input: { index: 0 }, startedBy: "owner", deadlineMs: 60_000, creationKey: "approval-wait" };
    const run = await createRun(database, tenant, input);
    // Ten minutes pass, ten times the run's deadline.
    await database.query("UPDATE workflow_runs SET created_at = created_at - interval '10 minutes', deadline_at = deadline_at - interval '10 minutes'");
    await changeApprovalClock("created_at = created_at - interval '10 minutes'");

    expect(await repairScheduling(database, 60_000)).toMatchObject({ timedOutRuns: 0, expiredApprovals: 0 });
    const waiting = await getRun(database, tenant, run.id);
    expect(waiting.lifecycle).toBe("OPEN");
    expect(waiting.deadlineAt.getTime()).toBeGreaterThan(Date.now() + 50_000);

    const [approval] = await getRunApprovals(database, tenant, run.id, "reviewer") as Array<{ id: string; proposalHash: string; payloadHash: string }>;
    await decideApproval(database, tenant, approval!.id, {
      decision: "APPROVE",
      proposalHash: approval!.proposalHash,
      payloadHash: approval!.payloadHash,
      decisionRequestId: randomUUID(),
    }, { id: "reviewer", role: "research-reviewer" });

    // The same request still names the same run, although its deadline moved.
    expect((await createRun(database, tenant, input)).id).toBe(run.id);
    const approved = await getRun(database, tenant, run.id);
    expect(approved.deadlineAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(approved.deadlineAt.getTime()).toBeLessThanOrEqual(Date.now() + 60_000);
    const next = approved.steps[1]!;
    const claim = await claimOperation(database, {
      runId: run.id, operationId: next.id, workflowVersionId: versionId, dispatchGeneration: 1,
    }, "worker", 15_000);
    await completeOperation(database, claim!, executeDeterministicOperation(claim!));
    expect((await getRun(database, tenant, run.id)).lifecycle).toBe("SUCCEEDED");
  }, 30_000);

  it("still ends the run when the approval itself expires after the original deadline", async () => {
    const versionId = await createVersion(withApproval);
    const run = await createRun(database, tenant, { workflowVersionId: versionId, input: {}, startedBy: "owner", deadlineMs: 60_000 });
    await database.query("UPDATE workflow_runs SET deadline_at = now() - interval '1 minute'");
    await changeApprovalClock("expires_at = now() - interval '1 second'");
    expect(await repairScheduling(database, 60_000)).toMatchObject({ expiredApprovals: 1, timedOutRuns: 0 });
    expect(await getRun(database, tenant, run.id)).toMatchObject({ lifecycle: "FAILED", failure: { code: "APPROVAL_EXPIRED" } });
  }, 30_000);
});
