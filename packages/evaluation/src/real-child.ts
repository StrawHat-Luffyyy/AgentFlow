import { randomInt } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { Queue, Worker } from "bullmq";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { migrate } from "@agentflow/db";
import type { LLMResponse } from "@agentflow/harness";
import { claimOperation, classifyOperationError, completeOperation, prepareToolExecution,
  publishToControlledReceiver, type ExecutionFaultHooks } from "@agentflow/runtime";
import { operationJobSchema } from "@agentflow/shared";
import { createApp } from "../../../apps/api/src/app.js";
import { ensureAdminUser, readCredentials } from "../../../apps/api/src/auth.js";
import { createOutboxDispatcher } from "../../../apps/api/src/outbox.js";
import { createRecoveryScheduler } from "../../../apps/api/src/scheduler.js";
import { redisConnection } from "../../../apps/api/src/redis.js";
import { PluginRegistry } from "@agentflow/plugins";
import { researchPlugin } from "@agentflow/research";
import { processOperationJob } from "../../../apps/worker/src/worker.js";
import { referenceDefinition, Evidence, evidenceDatabase, executeCommonOperation, measuredHarness,
  publicationTarget, digest, dbosApplicationVersion, isNaiveSystem, type LlmRecorder, type RealConfig } from "./real-common.js";
import { runNaiveAgent, type NaiveMode } from "./naive-agent.js";
import { listenWithRetry } from "./runner-config.js";

const config = JSON.parse(process.env.AGENTFLOW_EVALUATION_CONFIG!) as RealConfig;
const definition = referenceDefinition(config);
const db = evidenceDatabase(config.databaseUrl);
const evidence = new Evidence(db, config);
const role = process.argv[2];
const connection = redisConnection(config.redisUrl);
const notify = (message: unknown) => process.send?.(message);
const initialInput = { publicationTarget: publicationTarget(config.trialId) };

type Step = typeof definition.steps[number];

async function boundedOperation(step: Step, input: Record<string, unknown>, options: { llmRecorder?: LlmRecorder } = {}) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { return await executeCommonOperation(step, input, evidence, options); }
    catch (error) {
      const failure = classifyOperationError(error);
      await evidence.event("operation-error", step.key, failure);
      if (failure.errorClass === "PERMANENT" || attempt === 3) throw error;
      const backoff = randomInt(config.retryMs * 2 ** (attempt - 1) + 1);
      await delay(Math.max(backoff, failure.retryAfterMs ?? 0));
    }
  }
  throw new Error("Retry budget exhausted");
}

/** C1 activity history: a recorded result is replayed instead of re-executed (Temporal-style). */
const activityHistory = {
  async get<T>(key: string): Promise<T | null> {
    const row = await db.query<{ result_json: T }>(
      "SELECT result_json FROM evaluation_activity_history WHERE trial_id=$1 AND activity_key=$2", [config.trialId, key]);
    return row.rows[0]?.result_json ?? null;
  },
  async put(key: string, value: unknown): Promise<void> {
    await db.query(`INSERT INTO evaluation_activity_history(trial_id, activity_key, result_json)
      VALUES($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`, [config.trialId, key, JSON.stringify(value)]);
  },
};

/**
 * Temporal-style workflow. C1 records every LLM call and agent tool call as its own activity;
 * C1-step (perCallActivities false) records only whole steps, so an agent loop that crashes
 * mid-way re-runs from its first call.
 */
async function runTemporalStyle(perCallActivities: boolean): Promise<void> {
  const llmRecorder: LlmRecorder | undefined = perCallActivities ? {
    lookup: (key) => activityHistory.get<LLMResponse>(`llm:${key}`),
    store: (key, response) => activityHistory.put(`llm:${key}`, response),
    lookupTool: (key) => activityHistory.get<Record<string, unknown>>(`tool:${key}`),
    storeTool: (key, output) => activityHistory.put(`tool:${key}`, output),
  } : undefined;
  let state: Record<string, unknown> = initialInput;
  for (const step of definition.steps) {
    const key = `step:${step.key}`;
    const recorded = await activityHistory.get<Record<string, unknown>>(key);
    if (recorded) {
      state = recorded;
      await evidence.event("activity-replayed", step.key, { activityKey: key });
      continue;
    }
    state = await boundedOperation(step, state, llmRecorder ? { llmRecorder } : {});
    await activityHistory.put(key, state);
    await evidence.event("reference-checkpoint", step.key);
  }
}

async function runCheckpointerStyle(): Promise<void> {
  const last = await db.query<{ position: number; state_json: Record<string, unknown> }>(
    `SELECT position, state_json FROM evaluation_node_checkpoints WHERE trial_id=$1
     ORDER BY position DESC LIMIT 1`, [config.trialId]);
  let state: Record<string, unknown> = last.rows[0]?.state_json ?? initialInput;
  const start = last.rows[0] ? last.rows[0].position + 1 : 0;
  for (let position = start; position < definition.steps.length; position++) {
    const step = definition.steps[position]!;
    state = await boundedOperation(step, state);
    await db.query(`INSERT INTO evaluation_node_checkpoints(trial_id, position, node_key, state_json)
      VALUES($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING`, [config.trialId, position, step.key, JSON.stringify(state)]);
    await evidence.event("reference-checkpoint", step.key);
  }
}

if (role === "api") {
  await migrate(db);
  if (process.env.AGENTFLOW_ADMIN_PASSWORD) {
    await ensureAdminUser(db, process.env.AGENTFLOW_ADMIN_PASSWORD, process.env.AGENTFLOW_ADMIN_USERNAME || "admin");
  }
  const queue = new Queue(config.queue, { connection });
  queue.on("error", (error) => console.error(error));
  const dispatcher = createOutboxDispatcher(db, queue, 20);
  const scheduler = createRecoveryScheduler(db, 50, 300, queue);
  const port = Number(process.env.AGENTFLOW_API_PORT || config.apiPort || 0);
  const app = createApp(db, queue, readCredentials(), { plugins: new PluginRegistry([researchPlugin]) });
  // A killed API can leave the port held briefly; retry the bind while it is EADDRINUSE.
  await listenWithRetry(() => new Promise<void>((resolve, reject) => {
    const server = app.listen(port, "0.0.0.0", () => {
      const address = server.address();
      notify({ ready: true, port: typeof address === "object" && address ? address.port : port });
      resolve();
    });
    server.once("error", (err) => reject(err));
  }), { attempts: 15, delayMs: 300 });
  dispatcher.start(); scheduler.start();
} else if (role === "worker") {
  const starts = new Map<string, number>();
  const hooks: ExecutionFaultHooks = {
    async hit(boundary, operation, call) {
      if (boundary === "completion-start") { starts.set(operation.operationId, performance.now()); return; }
      const detail = boundary === "after-checkpoint-commit"
        ? { checkpointMs: performance.now() - starts.get(operation.operationId)!, operationId: operation.operationId }
        : { operationId: operation.operationId, attempt: operation.attemptNo, ...(call?.turn === undefined ? {} : { turn: call.turn }) };
      if (boundary === "before-checkpoint-commit") return;
      await evidence.boundary(boundary, operation.nodeKey, detail);
    },
  };
  // A1-nojournal is an evaluation-only ablation: production never disables journal replay.
  const agentOptions = config.system === "A1-nojournal" ? { llmJournalReplay: false } : {};
  const plugins = new PluginRegistry([researchPlugin]);
  const worker = new Worker(config.queue, async (job) => {
    // A0 removes only receiver cooperation in this evaluation adapter. Production A1 is unchanged.
    const step = config.system === "A0"
      ? await db.query<{ kind: string }>("SELECT kind FROM workflow_steps WHERE id=$1", [job.data.operationId]) : null;
    if (step?.rows[0]?.kind === "TOOL") {
      const operation = await claimOperation(db, operationJobSchema.parse(job.data), `eval-${process.pid}`, config.leaseMs);
      if (!operation) return;
      await hooks.hit("before-operation", operation);
      const intent = await prepareToolExecution(db, operation);
      await evidence.event("effect-send", operation.nodeKey, { payloadHash: digest(operation.input) });
      const result = await publishToControlledReceiver(db, { ...intent, effectClass: "UNSAFE_WRITE" }, operation.input);
      await hooks.hit("after-receiver-commit", operation);
      return completeOperation(db, operation, { published: true, receiverId: result.receiverId, receipt: result.receipt }, hooks);
    }
    return processOperationJob(db, `eval-${process.pid}`, config.leaseMs, job,
      Math.max(100, Math.floor(config.leaseMs / 3)), 60_000, measuredHarness(evidence), hooks, agentOptions, {}, plugins);
  }, { connection, concurrency: 1, lockDuration: config.leaseMs });
  worker.on("error", (error) => console.error(error));
  worker.on("failed", (_job, error) => console.error(error));
  await worker.waitUntilReady();
  notify({ ready: true });
} else {
  await evidence.event("process-ready");
  notify({ ready: true });
  try {
    if (config.system === "DBOS") {
      const workflow = DBOS.registerWorkflow(async () => {
        let state: Record<string, unknown> = initialInput;
        for (const step of definition.steps) {
          const input = state;
          state = await DBOS.runStep(() => boundedOperation(step, input), { name: step.key });
          await evidence.event("reference-checkpoint", step.key);
        }
        return state;
      }, { name: "matchedCloudComparison" });
      // DBOS.launch() recovers every PENDING workflow of the same application version. A
      // per-trial version keeps a restarted process to its own trial's workflow, so a workflow
      // left unfinished by an earlier censored or failed trial is never resumed here.
      DBOS.setConfig({ name: "agentflow-matched-reference", applicationVersion: dbosApplicationVersion(config.trialId), systemDatabaseUrl: config.dbosUrl, enableOTLP: false });
      await DBOS.launch();
      const handle = await DBOS.startWorkflow(workflow, { workflowID: config.trialId, workflowIDReusePolicy: "return-existing" })();
      await handle.getResult();
      await evidence.event("reference-steps", null, await DBOS.listWorkflowSteps(handle.workflowID));
      await DBOS.shutdown();
    } else if (config.system === "C1" || config.system === "C1-step") {
      await runTemporalStyle(config.system === "C1");
    } else if (config.system === "C2") {
      await runCheckpointerStyle();
    } else if (isNaiveSystem(config.system)) {
      await runNaiveAgent({ mode: config.system as NaiveMode, steps: definition.steps, initialInput, evidence, retryMs: config.retryMs });
    } else {
      // The supervisor preserves identity, but this process always starts with an empty cursor/state.
      let state: Record<string, unknown> = initialInput;
      for (const step of definition.steps) {
        state = await boundedOperation(step, state);
        await evidence.event("volatile-return", step.key, { outputHash: digest(state) });
      }
    }
    // One event per finished invocation: duplicate triggers (D1) wait for two of them.
    await evidence.event("invocation-done", null, { outcome: "SUCCEEDED" });
    await db.query("UPDATE evaluation_trials SET outcome='SUCCEEDED', finished_at=clock_timestamp() WHERE id=$1", [config.trialId]);
    notify({ done: true });
  } catch (error) {
    await evidence.event("invocation-done", null, { outcome: "FAILED", error: String(error) });
    await db.query("UPDATE evaluation_trials SET outcome='FAILED',error=$2,finished_at=clock_timestamp() WHERE id=$1", [config.trialId, String(error)]);
    notify({ done: true, error: String(error) });
  }
  await db.end();
  process.exit(0);
}
