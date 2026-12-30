import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Database } from "@agentflow/db";
import { createRun, createWorkflow, createWorkflowVersion, personalTenant } from "@agentflow/runtime";
import type { WorkflowDefinition } from "@agentflow/shared";
import { quantile } from "../statistics.js";
import { docker, Partition, Session, until, type RunningProcess, type Services, type Tenant } from "./stack.js";

export interface LoadOptions {
  /** Runs already in the tenant when GET /runs and POST /runs are measured. */
  tenantRuns: number;
  /** Process kills in the crash campaign. */
  crashes: number;
  /** Workers alive at once in the crash campaign. */
  crashWorkers: number;
  /** Seconds the no-op throughput is measured for. */
  throughputSeconds: number;
  /** Runs one tenant has queued when the other tenant's delay is measured. */
  backlogRuns: number;
}

/** One service target from ARCHITECTURE.md section 8, as measured. */
export interface Measurement {
  id: string;
  target: string;
  measured: string;
  met: boolean;
  note?: string;
}

export interface ScenarioResult {
  measurements: Measurement[];
  /** Everything the measurements were computed from. */
  raw: unknown;
}

export interface ScenarioContext {
  services: Services;
  options: LoadOptions;
  open(name: string, environment?: Record<string, string>): Promise<Session>;
  log(message: string): void;
}

/** The reference setup's workers. Its pool covers the concurrency, with room for lease renewals. */
const referenceWorker = { WORKER_CONCURRENCY: "16", DATABASE_POOL_MAX: "20" };

const noOpSteps = (count: number): WorkflowDefinition => ({
  steps: Array.from({ length: count }, (_, index) => ({ key: `step-${index + 1}`, kind: "DETERMINISTIC" as const, handler: "finalize" as const })),
});

/** Pure step, external write, pure step. The receiver's ledger is evidence the runtime does not control. */
const publishingSteps: WorkflowDefinition = {
  steps: [
    { key: "prepare", kind: "DETERMINISTIC", handler: "generate-summary" },
    { key: "publish", kind: "TOOL", handler: "publish-report", toolVersion: "1", effectClass: "RECEIVER_IDEMPOTENT_WRITE" },
    { key: "finish", kind: "DETERMINISTIC", handler: "finalize" },
  ],
};

async function publishVersion(session: Session, tenant: Tenant, definition: WorkflowDefinition): Promise<string> {
  const scope = await personalTenant(session.database, tenant.id);
  const workflow = await createWorkflow(session.database, scope, { name: `load-${randomUUID().slice(0, 8)}`, description: "", ownerId: tenant.id });
  return (await createWorkflowVersion(session.database, scope, workflow.id, 1, definition)).id;
}

async function parallel<T>(count: number, concurrency: number, work: (index: number) => Promise<T>): Promise<T[]> {
  const results = new Array<T>(count);
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < count) {
      const index = next++;
      results[index] = await work(index);
    }
  }));
  return results;
}

/** Queues runs without the API, so building a backlog does not depend on what is being measured. */
async function queueRuns(session: Session, tenant: Tenant, workflowVersionId: string, count: number, deadlineMs = 3_600_000) {
  const scope = await personalTenant(session.database, tenant.id);
  return parallel(count, 12, async (index) =>
    (await createRun(session.database, scope, { workflowVersionId, input: { index }, startedBy: tenant.id, deadlineMs })).id);
}

const openRuns = async (session: Session): Promise<number> =>
  (await session.database.query<{ count: number }>("SELECT count(*)::integer AS count FROM workflow_runs WHERE lifecycle = 'OPEN'")).rows[0]!.count;

function latency(samples: readonly number[]) {
  const at = (probability: number) => Math.round((quantile(samples, probability) ?? Number.NaN) * 10) / 10;
  return { samples: samples.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

/** First claim of each step after it became ready, in ms, on PostgreSQL's clock. */
const claimDelays = async (session: Session, ownerId: string): Promise<number[]> =>
  (await session.database.query<{ ms: number }>(
    `SELECT (EXTRACT(EPOCH FROM (sa.started_at - ws.created_at)) * 1000)::float8 AS ms
     FROM step_attempts sa JOIN workflow_steps ws ON ws.id = sa.step_id
     JOIN workflow_runs wr ON wr.id = ws.run_id JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     JOIN workflows w ON w.id = wv.workflow_id
     WHERE sa.attempt_no = 1 AND w.owner_id = $1 ORDER BY sa.started_at`, [ownerId])).rows.map((row) => row.ms);

export interface LedgerAudit {
  accepted: number;
  /** Accepted runs the database does not have, or that never reached an end. */
  lost: number;
  /** Accepted runs that ended, but not as SUCCEEDED, with the reasons. */
  notSucceeded: number;
  notSucceededReasons: Record<string, number>;
  /** Steps with more than one accepted commit, by attempt, by audit event, and by checkpoint count. */
  stepsWithTwoSucceededAttempts: number;
  stepsWithTwoSuccessEvents: number;
  runsWithWrongCheckpointCount: number;
  /** From the receiver's own ledger: payloads it applied more than once, and succeeded runs it never saw. */
  publicationsAppliedTwice: number;
  succeededRunsNeverPublished: number;
}

/** Compares what callers were told with what PostgreSQL and the receiver hold. */
export async function auditLedger(database: Database, accepted: readonly string[], published: boolean): Promise<LedgerAudit> {
  const count = async (sql: string, values: unknown[] = []) =>
    (await database.query<{ count: number }>(`SELECT count(*)::integer AS count FROM (${sql}) found`, values)).rows[0]!.count;
  const reasons = await database.query<{ reason: string; count: number }>(
    `SELECT lifecycle || ': ' || COALESCE(failure_json->>'code', 'no code') AS reason, count(*)::integer AS count
     FROM workflow_runs WHERE id = ANY($1::uuid[]) AND lifecycle NOT IN ('OPEN', 'SUCCEEDED') GROUP BY 1`, [accepted]);
  return {
    accepted: accepted.length,
    lost: await count(`SELECT 1 FROM unnest($1::uuid[]) AS told(id) LEFT JOIN workflow_runs wr ON wr.id = told.id
      WHERE wr.id IS NULL OR wr.lifecycle = 'OPEN'`, [accepted]),
    notSucceeded: reasons.rows.reduce((sum, row) => sum + row.count, 0),
    notSucceededReasons: Object.fromEntries(reasons.rows.map((row) => [row.reason, row.count])),
    stepsWithTwoSucceededAttempts: await count("SELECT step_id FROM step_attempts WHERE status = 'SUCCEEDED' GROUP BY 1 HAVING count(*) > 1"),
    stepsWithTwoSuccessEvents: await count("SELECT step_id FROM audit_events WHERE type = 'OPERATION_SUCCEEDED' GROUP BY 1 HAVING count(*) > 1"),
    runsWithWrongCheckpointCount: await count(
      `SELECT wr.id FROM workflow_runs wr WHERE wr.lifecycle = 'SUCCEEDED'
         AND (SELECT count(*) FROM checkpoints c WHERE c.run_id = wr.id) <>
             (SELECT count(*) FROM workflow_steps ws WHERE ws.run_id = wr.id AND ws.status = 'SUCCEEDED') + 1`),
    publicationsAppliedTwice: published
      ? await count("SELECT payload_json->'source'->>'key' FROM controlled_publication_effects GROUP BY 1 HAVING count(*) > 1") : 0,
    succeededRunsNeverPublished: published
      ? await count(`SELECT wr.id FROM workflow_runs wr WHERE wr.lifecycle = 'SUCCEEDED' AND NOT EXISTS (
          SELECT 1 FROM controlled_publication_effects e WHERE e.payload_json->'source'->>'key' = wr.input_json->>'key')`) : 0,
  };
}

export const duplicatesIn = (audit: LedgerAudit): number =>
  audit.stepsWithTwoSucceededAttempts + audit.stepsWithTwoSuccessEvents + audit.runsWithWrongCheckpointCount + audit.publicationsAppliedTwice;

/** Every accepted run ended as SUCCEEDED, and every publication they claim reached the receiver. */
export const nothingMissing = (audit: LedgerAudit): boolean =>
  audit.accepted > 0 && audit.lost === 0 && audit.notSucceeded === 0 && audit.succeededRunsNeverPublished === 0;

const auditLine = (audit: LedgerAudit): string =>
  `${audit.lost} lost, ${duplicatesIn(audit)} duplicate commits, ${audit.notSucceeded} not succeeded, ${audit.succeededRunsNeverPublished} never published, of ${audit.accepted} accepted runs`;

/** Fills one tenant's history directly in SQL. Steps are included because every listed run adds up its own. */
async function seedHistory(session: Session, tenant: Tenant, runs: number): Promise<void> {
  const versions = await parallel(20, 5, () => publishVersion(session, tenant, noOpSteps(2)));
  const batch = 100_000;
  await parallel(Math.ceil(runs / batch), 4, (index) => session.database.query(
    `WITH seeded AS (
       INSERT INTO workflow_runs (id, workflow_version_id, input_json, input_hash, lifecycle, deadline_at, created_at, finished_at)
       SELECT gen_random_uuid(), ($1::uuid[])[1 + n % 20], '{"topic":"history"}', repeat('0', 64),
         CASE n % 33 WHEN 0 THEN 'FAILED' WHEN 1 THEN 'CANCELLED' WHEN 2 THEN 'TIMED_OUT' ELSE 'SUCCEEDED' END,
         now(), now() - n * interval '7 seconds', now() - n * interval '7 seconds'
       FROM generate_series($2::integer, $3::integer) n
       RETURNING id, created_at
     )
     INSERT INTO workflow_steps (id, run_id, node_key, position, kind, handler, status, input_json, attempt_count, created_at, completed_at)
     SELECT gen_random_uuid(), seeded.id, 'step-' || position, position - 1, 'DETERMINISTIC', 'finalize', 'SUCCEEDED', '{}', 1, created_at, created_at
     FROM seeded CROSS JOIN generate_series(1, 2) AS position`,
    [versions, index * batch + 1, Math.min((index + 1) * batch, runs)],
  ));
  // What autovacuum does on its own after a while; without it the first queries measure its absence.
  await session.database.query("VACUUM ANALYZE workflow_runs");
  await session.database.query("VACUUM ANALYZE workflow_steps");
}

async function apiLatency({ open, options, log }: ScenarioContext): Promise<ScenarioResult> {
  const session = await open("api");
  try {
    const { a } = session.tenants;
    log(`seeding ${options.tenantRuns.toLocaleString("en-US")} runs`);
    await seedHistory(session, a, options.tenantRuns);
    await session.startApi();
    session.startWorker("w1", referenceWorker);
    session.startWorker("w2", referenceWorker);

    type Page = { nextCursor: string | null; runs: Array<{ id: string }>; total: number };
    const measure = async (path: (index: number) => string, requests = 300) => {
      const answers = await parallel(requests, 4, (index) => session.request<Page>(a, "GET", path(index)));
      if (answers.some((answer) => answer.status !== 200)) throw new Error(`GET ${path(0)} failed`);
      return answers.map((answer) => answer.ms);
    };
    // Twenty cursors spread over the whole history, taken from the runs themselves.
    const deep = (await session.database.query<{ cursor: string }>(
      `SELECT (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint || '_' || id AS cursor
       FROM workflow_runs TABLESAMPLE SYSTEM (1) ORDER BY random() LIMIT 20`)).rows.map((row) => row.cursor);
    await measure(() => "/runs", 20); // connections and plans warm up
    const listing: Record<string, number[]> = {
      "newest 50": await measure(() => "/runs"),
      "newest 100 (the console)": await measure(() => "/runs?limit=100"),
      "50 at a cursor anywhere in the history": await measure((index) => `/runs?cursor=${deep[index % deep.length]!}`),
      "newest 50 failed": await measure(() => "/runs?status=FAILED"),
      "newest 50 running (none match)": await measure(() => "/runs?status=RUNNING"),
    };

    log("creating runs");
    const version = await publishVersion(session, a, noOpSteps(2));
    // 50 requests a second on a schedule of their own: a slow answer does not hold back the next request.
    const creations = await Promise.all(Array.from({ length: 1_000 }, async (_, index) => {
      await delay(index * 20);
      return session.request<{ id: string }>(a, "POST", "/runs", { workflowVersionId: version, input: { index } });
    }));
    const failedCreations = creations.filter((answer) => answer.status !== 201).length;
    const create = creations.map((answer) => answer.ms);

    const pages = Object.fromEntries(Object.entries(listing).map(([name, samples]) => [name, latency(samples)]));
    const worst = Object.entries(pages).reduce((slowest, entry) => (entry[1].p95 > slowest[1].p95 ? entry : slowest));
    const created = latency(create);
    return {
      measurements: [
        {
          id: "list-runs", target: "GET /runs p95 under 150 ms with 1 million runs in the tenant",
          measured: `p95 ${worst[1].p95} ms for the slowest of ${Object.keys(pages).length} kinds of page (${worst[0]}), ${options.tenantRuns.toLocaleString("en-US")} runs, 4 clients`,
          met: worst[1].p95 < 150 && options.tenantRuns >= 1_000_000,
          ...(options.tenantRuns < 1_000_000 ? { note: "Fewer runs than the target names, so it does not count as met." } : {}),
        },
        {
          id: "create-run", target: "POST /runs p95 under 100 ms",
          measured: `p95 ${created.p95} ms at 50 requests/s, ${failedCreations} failed of ${creations.length}`,
          met: created.p95 < 100 && failedCreations === 0,
        },
      ],
      raw: { tenantRuns: options.tenantRuns, listing: pages, create: created, failedCreations, samples: { listing, create } },
    };
  } finally {
    await session.close();
  }
}

async function idleClaim({ open, log }: ScenarioContext): Promise<ScenarioResult> {
  const session = await open("idle");
  try {
    const { a } = session.tenants;
    const version = await publishVersion(session, a, noOpSteps(5));
    await session.startApi();
    session.startWorker("w1", referenceWorker);
    session.startWorker("w2", referenceWorker);
    await delay(3_000);
    log("starting one run every 150 ms");
    await Promise.all(Array.from({ length: 100 }, async (_, index) => {
      await delay(index * 150 + Math.random() * 100);
      const answer = await session.request(a, "POST", "/runs", { workflowVersionId: version, input: { index } });
      if (answer.status !== 201) throw new Error(`POST /runs answered ${answer.status}`);
    }));
    await until(async () => (await openRuns(session)) === 0, 60_000, "idle runs to finish");
    const samples = await claimDelays(session, a.id);
    const delays = latency(samples);
    return {
      measurements: [{
        id: "idle-claim", target: "Ready step to worker claim p95 under 500 ms, workers idle",
        measured: `p95 ${delays.p95} ms over ${delays.samples} steps`, met: delays.p95 < 500,
      }],
      raw: { delays, samples },
    };
  } finally {
    await session.close();
  }
}

async function throughput({ open, options, log }: ScenarioContext): Promise<ScenarioResult> {
  const session = await open("throughput");
  try {
    const { a } = session.tenants;
    const version = await publishVersion(session, a, noOpSteps(10));
    // Enough for twice the target rate over the whole window, so the backlog cannot run dry unnoticed.
    const runs = Math.ceil((options.throughputSeconds + 15) * 400 / 10);
    log(`queueing ${runs} runs of 10 steps`);
    await queueRuns(session, a, version, runs);
    session.startWorker("w1", referenceWorker);
    session.startWorker("w2", referenceWorker);
    await session.startApi();
    await until(async () => (await session.database.query("SELECT 1 FROM step_attempts WHERE status = 'SUCCEEDED' LIMIT 1")).rowCount === 1, 60_000, "the first step");
    log(`measuring for ${options.throughputSeconds} s`);
    await delay((5 + options.throughputSeconds) * 1_000);
    const seconds = (await session.database.query<{ second: number; steps: number }>(
      `SELECT floor(EXTRACT(EPOCH FROM (finished_at - (SELECT min(finished_at) FROM step_attempts))))::integer AS second, count(*)::integer AS steps
       FROM step_attempts WHERE status = 'SUCCEEDED' GROUP BY 1 ORDER BY 1`)).rows;
    const remaining = await openRuns(session);
    // The first five seconds fill the queue and warm the processes up.
    const window = Array.from({ length: options.throughputSeconds }, (_, index) => seconds.find((row) => row.second === index + 5)?.steps ?? 0);
    const rate = Math.round(window.reduce((sum, steps) => sum + steps, 0) / window.length);
    const tens = Array.from({ length: Math.floor(window.length / 10) }, (_, index) =>
      Math.round(window.slice(index * 10, index * 10 + 10).reduce((sum, steps) => sum + steps, 0) / 10));
    const lowest = Math.min(...tens);
    const ranDry = remaining === 0;
    return {
      measurements: [{
        id: "throughput", target: "200 steps per second sustained with no-op handlers",
        measured: `${rate} steps/s over ${options.throughputSeconds} s; slowest 10 s: ${lowest} steps/s`,
        met: lowest >= 200 && options.throughputSeconds >= 60,
        ...(ranDry ? { note: "The backlog ran out inside the window, so the rate is a lower bound." }
          : options.throughputSeconds < 60 ? { note: "Under a minute is not sustained, so it does not count as met." } : {}),
      }],
      raw: { queuedRuns: runs, remainingRuns: remaining, stepsPerSecond: window, stepsPerSecondByTenSeconds: tens },
    };
  } finally {
    await session.close();
  }
}

async function recovery({ open, log }: ScenarioContext): Promise<ScenarioResult> {
  const leaseMs = 15_000;
  const session = await open("recovery");
  try {
    const { a } = session.tenants;
    const version = await publishVersion(session, a, noOpSteps(1));
    await session.startApi();
    const samples: number[] = [];
    for (let round = 1; round <= 2; round += 1) {
      log(`killing a worker with 8 claimed steps (round ${round} of 2)`);
      const victim = session.startWorker(`victim-${round}`, { WORKER_CONCURRENCY: "8", LOAD_HOLD_MS: "600000" });
      const ids = await queueRuns(session, a, version, 8);
      const claimed = async () => (await session.database.query<{ count: number }>(
        "SELECT count(*)::integer AS count FROM workflow_steps WHERE run_id = ANY($1::uuid[]) AND status = 'RUNNING'", [ids])).rows[0]!.count;
      await until(async () => (await claimed()) === 8, 60_000, "the victim to claim its steps");
      const survivor = session.startWorker(`survivor-${round}`, referenceWorker);
      // Long enough for the leases to have been renewed, and a different point of the renewal each round.
      await delay(3_000 + round * 2_500);
      const killedAt = (await session.database.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      await victim.kill();
      await until(async () => (await openRuns(session)) === 0, 90_000, "the runs to recover");
      const taken = await session.database.query<{ ms: number }>(
        `SELECT (EXTRACT(EPOCH FROM (min(sa.started_at) - $2::timestamptz)) * 1000)::float8 AS ms
         FROM step_attempts sa JOIN workflow_steps ws ON ws.id = sa.step_id
         WHERE ws.run_id = ANY($1::uuid[]) AND sa.attempt_no > 1 GROUP BY ws.id`, [ids, killedAt]);
      samples.push(...taken.rows.map((row) => row.ms));
      await survivor.kill();
    }
    const delays = latency(samples);
    return {
      measurements: [{
        id: "recovery", target: "Recovery after a worker is killed within lease duration plus 5 s",
        measured: `slowest ${(delays.max / 1_000).toFixed(1)} s with a ${leaseMs / 1_000} s lease, over ${delays.samples} steps`,
        met: delays.samples === 16 && delays.max <= leaseMs + 5_000,
      }],
      raw: { leaseMs, delays, samples, includes: "lease expiry, scheduler poll, retry delay (up to 1 s, jittered), dispatch and claim" },
    };
  } finally {
    await session.close();
  }
}

async function fairness(context: ScenarioContext): Promise<ScenarioResult> {
  const quick = await fairnessWith(context, 0);
  // Agents spend seconds on a step, so a delivery behind even a few others would wait long.
  const slow = await fairnessWith(context, 1_000);
  return { measurements: [...quick.measurements, ...slow.measurements], raw: { noOp: quick.raw, oneSecond: slow.raw } };
}

async function fairnessWith({ open, options, log }: ScenarioContext, stepMs: number): Promise<ScenarioResult> {
  const session = await open(stepMs === 0 ? "fairness" : "fairness-slow");
  const worker = { ...referenceWorker, LOAD_HOLD_MS: String(stepMs) };
  try {
    const { a, b } = session.tenants;
    const [busy, quiet] = [await publishVersion(session, a, noOpSteps(2)), await publishVersion(session, b, noOpSteps(1))];
    log(`queueing ${options.backlogRuns.toLocaleString("en-US")} runs for one tenant`);
    await queueRuns(session, a, busy, options.backlogRuns);
    await session.startApi();
    // The backlog has the queue to itself before the other tenant arrives.
    await until(async () => (await session.database.query("SELECT 1 FROM outbox WHERE published_at IS NOT NULL LIMIT 1")).rowCount === 1, 60_000, "the backlog to reach the queue");
    session.startWorker("w1", worker);
    session.startWorker("w2", worker);
    await delay(3_000);
    log("starting 50 runs for the other tenant");
    await Promise.all(Array.from({ length: 50 }, async (_, index) => {
      await delay(index * 100);
      const answer = await session.request(b, "POST", "/runs", { workflowVersionId: quiet, input: { index }, deadlineMs: 3_600_000 });
      if (answer.status !== 201) throw new Error(`POST /runs answered ${answer.status}`);
    }));
    const waitMs = 120_000;
    const allClaimed = await until(async () => (await claimDelays(session, b.id)).length === 50, waitMs, "claims").then(() => true, () => false);
    const samples = await claimDelays(session, b.id);
    const delays = latency(samples);
    return {
      measurements: [{
        id: stepMs === 0 ? "fairness" : "fairness-slow",
        target: `Claim delay p95 under 2 s for one tenant while another has a 10,000-run backlog${stepMs === 0 ? "" : " of steps that take 1 s"}`,
        measured: allClaimed ? `p95 ${(delays.p95 / 1_000).toFixed(1)} s over ${samples.length} runs behind ${options.backlogRuns.toLocaleString("en-US")}`
          : `${50 - samples.length} of 50 runs still unclaimed after ${waitMs / 1_000} s`,
        met: allClaimed && delays.p95 < 2_000 && options.backlogRuns >= 10_000,
      }],
      raw: { backlogRuns: options.backlogRuns, allClaimed, delays, samples },
    };
  } finally {
    await session.close();
  }
}

/** Keeps a steady number of publishing runs in flight through the API, and records every run it accepted. */
class Feeder {
  readonly accepted: string[] = [];
  #stopped = false;
  #loops: Promise<void>[] = [];

  constructor(private readonly session: Session, private readonly version: string, private readonly inFlight: number) {}

  start(): void {
    let open = 0;
    const count = (async () => {
      while (!this.#stopped) {
        open = await openRuns(this.session).catch(() => open);
        await delay(100);
      }
    })();
    const send = async () => {
      while (!this.#stopped) {
        if (open >= this.inFlight) { await delay(50); continue; }
        const key = randomUUID();
        // A caller that gets no answer repeats the request under the same key until it does.
        while (!this.#stopped) {
          const answer = await this.session.request<{ id: string }>(this.session.tenants.a, "POST", "/runs", {
            workflowVersionId: this.version, input: { key }, creationKey: key, deadlineMs: 3_600_000,
            retryPolicy: { maxAttempts: 20, initialBackoffMs: 50, multiplier: 2, maxBackoffMs: 500 },
          }).catch(() => undefined);
          if (answer?.status === 201) { this.accepted.push(answer.body.id); open += 1; break; }
          await delay(100);
        }
      }
    };
    this.#loops = [count, ...Array.from({ length: 8 }, send)];
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.all(this.#loops);
  }
}

/** Short leases and polls, so that a scenario about recovery spends its time on faults and not on waiting. */
const quickRecovery = {
  OPERATION_LEASE_MS: "2000", LEASE_HEARTBEAT_MS: "500", SCHEDULER_POLL_MS: "200", DISPATCH_RECOVERY_MS: "2000",
};

async function outages(context: ScenarioContext): Promise<ScenarioResult> {
  const { services, open, log } = context;
  type Injection = { name: string; inject(session: Session): Promise<void> };
  const injections: Injection[] = [
    { name: "redis-flush", inject: async () => { await docker("exec", services.redis, "redis-cli", "flushall"); } },
    { name: "redis-restart", inject: async () => { await docker("kill", services.redis); await delay(5_000); await docker("start", services.redis); } },
    { name: "postgres-restart", inject: async () => { await docker("kill", services.postgres); await delay(3_000); await docker("start", services.postgres); } },
  ];
  const results: Record<string, LedgerAudit & { stepsPerSecond: number[]; injectedAtSecond: number }> = {};
  for (const { name, inject } of injections) {
    const session = await open(name.replace("-", "_"), quickRecovery);
    try {
      const feeder = new Feeder(session, await publishVersion(session, session.tenants.a, publishingSteps), 200);
      await session.startApi();
      session.startWorker("w1", referenceWorker);
      session.startWorker("w2", referenceWorker);
      feeder.start();
      await delay(6_000);
      log(`${name}, with work in flight`);
      const injectedAt = (await session.database.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      await inject(session);
      await services.ready();
      await delay(8_000);
      await feeder.stop();
      await until(async () => (await openRuns(session)) === 0, 60_000, "runs to finish").catch(() => undefined);
      const perSecond = await session.database.query<{ second: number; steps: number }>(
        `SELECT floor(EXTRACT(EPOCH FROM (finished_at - (SELECT min(finished_at) FROM step_attempts))))::integer AS second, count(*)::integer AS steps
         FROM step_attempts WHERE status = 'SUCCEEDED' GROUP BY 1 ORDER BY 1`);
      const injectedAtSecond = (await session.database.query<{ second: number }>(
        "SELECT EXTRACT(EPOCH FROM ($1::timestamptz - min(finished_at)))::float8 AS second FROM step_attempts", [injectedAt])).rows[0]!.second;
      results[name] = {
        ...await auditLedger(session.database, feeder.accepted, true),
        injectedAtSecond: Math.round(injectedAtSecond * 10) / 10,
        stepsPerSecond: Array.from({ length: (perSecond.rows.at(-1)?.second ?? 0) + 1 }, (_, second) =>
          perSecond.rows.find((row) => row.second === second)?.steps ?? 0),
      };
    } finally {
      await session.close();
    }
  }
  return {
    measurements: Object.entries(results).map(([name, audit]) => ({
      id: name, target: "No accepted run lost and no duplicate commit after the outage", measured: auditLine(audit),
      met: nothingMissing(audit) && duplicatesIn(audit) === 0,
    })),
    raw: results,
  };
}

async function partition({ services, open, log }: ScenarioContext): Promise<ScenarioResult> {
  const session = await open("partition", quickRecovery);
  const [postgres, redis] = [await Partition.to(services.postgresPort), await Partition.to(services.redisPort)];
  try {
    const { a } = session.tenants;
    const feeder = new Feeder(session, await publishVersion(session, a, publishingSteps), 60);
    await session.startApi();
    // The partitioned worker holds each step for longer than its lease survives without PostgreSQL,
    // so it comes back from the partition with finished work it must not be able to commit.
    const isolated = session.startWorker("isolated", {
      ...referenceWorker, LOAD_HOLD_MS: "5000",
      DATABASE_URL: services.databaseUrl(session.name, postgres.port),
      REDIS_URL: services.redisUrl(session.redisIndex, redis.port),
    });
    const held = async () => (await session.database.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workflow_steps WHERE status = 'RUNNING' AND lease_owner LIKE 'isolated-%'")).rows[0]!.count;
    feeder.start();
    await until(async () => (await held()) === 16, 30_000, "the isolated worker to claim steps");
    session.startWorker("connected", referenceWorker);
    log("cutting one worker off from PostgreSQL and Redis for 8 s");
    const stepsHeld = await held();
    postgres.drop(); redis.drop();
    await delay(8_000);
    postgres.heal(); redis.heal();
    await delay(6_000);
    await feeder.stop();
    await until(async () => (await openRuns(session)) === 0, 90_000, "runs to finish").catch(() => undefined);
    const takenOver = (await session.database.query<{ count: number }>(
      `SELECT count(DISTINCT step_id)::integer AS count FROM step_attempts WHERE worker_id LIKE 'isolated-%' AND status = 'ABANDONED'`)).rows[0]!.count;
    const audit = await auditLedger(session.database, feeder.accepted, true);
    return {
      measurements: [{
        id: "network-partition", target: "No accepted run lost and no duplicate commit after the outage",
        measured: `${auditLine(audit)}; ${takenOver} steps taken over from the cut-off worker`,
        met: takenOver > 0 && nothingMissing(audit) && duplicatesIn(audit) === 0,
      }],
      raw: { ...audit, stepsHeldAtPartition: stepsHeld, takenOver, isolatedWorkerSurvived: isolated.running() },
    };
  } finally {
    await session.close();
    postgres.close(); redis.close();
  }
}

async function crashes({ open, options, log }: ScenarioContext): Promise<ScenarioResult> {
  const settings = { ...quickRecovery, OPERATION_LEASE_MS: "1000", LEASE_HEARTBEAT_MS: "300", DISPATCH_RECOVERY_MS: "1000" };
  const session = await open("crashes", settings);
  const crashLog = join(session.directory, "crashes.jsonl");
  const boundaryCrashes = () => (existsSync(crashLog) ? readFileSync(crashLog, "utf8").trim().split("\n") : []);
  try {
    const feeder = new Feeder(session, await publishVersion(session, session.tenants.a, publishingSteps), options.crashWorkers * 12);
    await session.startApi();
    const startedAt = Date.now();
    const kills = { insideAStep: 0, atAnyMoment: 0, api: 0 };
    const total = () => kills.insideAStep + kills.atAnyMoment + kills.api;
    let live = 0;
    feeder.start();

    const worker = async (slot: number) => {
      while (total() < options.crashes) {
        // One worker in ten is killed from outside, wherever it is; the others kill themselves
        // at a random point of a step they have claimed.
        const fromOutside = Math.random() < 0.1;
        const child: RunningProcess = session.startWorker(`crash-${slot}`, {
          WORKER_CONCURRENCY: "4",
          ...(fromOutside ? {} : { LOAD_CRASH_LOG: crashLog }),
        });
        live += 1;
        if (fromOutside) {
          await delay(500 + Math.random() * 1_500);
          await child.kill();
          kills.atAnyMoment += 1;
        } else {
          // A worker that finds no work would never crash; replace it uncounted.
          const crashed = await Promise.race([child.exited.then(() => true), delay(20_000, false)]);
          if (crashed) kills.insideAStep += 1;
          else await child.kill();
        }
        live -= 1;
      }
    };
    const api = async () => {
      // One kill in fifty takes the API with it, and so the dispatcher and the scheduler.
      let next = 25;
      while (total() < options.crashes) {
        if (total() >= next) {
          next = total() + 50;
          await session.killApi();
          kills.api += 1;
          await session.startApi();
        }
        await delay(100);
      }
    };
    const progress = setInterval(() => log(`${total()} of ${options.crashes} crashes, ${feeder.accepted.length} runs accepted, ${live} workers alive`), 60_000);
    try {
      await Promise.all([api(), ...Array.from({ length: options.crashWorkers }, (_, slot) => worker(slot))]);
    } finally {
      clearInterval(progress);
      await feeder.stop();
    }
    log(`${total()} crashes done, letting ${await openRuns(session)} open runs finish`);
    session.startWorker("w1", referenceWorker);
    session.startWorker("w2", referenceWorker);
    await until(async () => (await openRuns(session)) === 0, 120_000, "runs to finish").catch(() => undefined);

    const audit = await auditLedger(session.database, feeder.accepted, true);
    const logged = boundaryCrashes().filter(Boolean).map((line) => JSON.parse(line) as { boundary: string });
    // The workers' own log is the second count of the same crashes; a process that died of anything else shows up here.
    const consistent = logged.length === kills.insideAStep;
    const attempts = (await session.database.query<{ status: string; count: number }>(
      "SELECT status, count(*)::integer AS count FROM step_attempts GROUP BY 1")).rows;
    // Shows whether a run that failed did so because its step had used every attempt it is allowed.
    const stepAttempts = (await session.database.query<{ step: string; status: string; attempts: number; steps: number }>(
      `SELECT node_key AS step, status, attempt_count AS attempts, count(*)::integer AS steps
       FROM workflow_steps GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`)).rows;
    const enough = total() >= 10_000;
    const crashesNote = `${total().toLocaleString("en-US")} crashes`;
    return {
      measurements: [
        {
          id: "lost-runs", target: "0 accepted runs lost in 10,000 injected crashes",
          measured: `${audit.lost} lost, ${audit.notSucceeded} not succeeded and ${audit.succeededRunsNeverPublished} never published of ${audit.accepted.toLocaleString("en-US")} accepted runs, ${crashesNote}`,
          met: enough && consistent && nothingMissing(audit),
          ...(enough ? {} : { note: "Fewer crashes than the target names, so it does not count as met." }),
        },
        {
          id: "duplicate-commits", target: "0 duplicate commits in the same campaign",
          measured: `${duplicatesIn(audit)} duplicate commits, ${crashesNote}`,
          met: enough && consistent && duplicatesIn(audit) === 0,
        },
      ],
      raw: {
        settings: { ...settings, crashingWorkers: options.crashWorkers, workerConcurrency: 4 },
        kills, crashesLoggedByWorkers: logged.length, consistent, audit, minutes: Math.round((Date.now() - startedAt) / 6_000) / 10,
        crashesByBoundary: logged.reduce<Record<string, number>>((counts, { boundary }) => ({ ...counts, [boundary]: (counts[boundary] ?? 0) + 1 }), {}),
        stepAttempts,
        attempts: Object.fromEntries(attempts.map((row) => [row.status, row.count])),
      },
    };
  } finally {
    await session.close();
  }
}

export const scenarios = { api: apiLatency, idle: idleClaim, throughput, recovery, fairness, outages, partition, crashes };
export type ScenarioName = keyof typeof scenarios;
