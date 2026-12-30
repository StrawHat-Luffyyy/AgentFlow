import { telemetry } from "./instrumentation.js";
import { databaseOptions, limitDefaults, loadConfig } from "@agentflow/config";
import { createDatabase, migrate } from "@agentflow/db";
import {
  AgentHarness,
  GeminiProvider,
  GroqProvider,
  ProviderRegistry,
  ToolRegistry,
} from "@agentflow/harness";
import { readSourceTool, ScriptedResearchProvider, ScriptedToolResearchProvider } from "@agentflow/research";
import { recordWorkerHeartbeat, type ExecutionFaultHooks } from "@agentflow/runtime";
import type { ConnectionOptions } from "bullmq";
import { advertisedProviders, processWorkerId, startHeartbeat } from "./heartbeat.js";
import { createOperationWorker } from "./worker.js";

function redisConnection(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  const connection: ConnectionOptions = { host: url.hostname, port: Number(url.port || 6379) };
  if (url.username) connection.username = decodeURIComponent(url.username);
  if (url.password) connection.password = decodeURIComponent(url.password);
  if (url.pathname.length > 1) connection.db = Number(url.pathname.slice(1));
  if (url.protocol === "rediss:") connection.tls = {};
  return connection;
}

/**
 * Runs a worker process until SIGINT or SIGTERM. Only the evaluation entry point
 * (packages/evaluation/src/worker-main.ts) passes fault hooks; the production entry has no way to.
 */
export async function startWorkerProcess(options: { faultHooks?: ExecutionFaultHooks } = {}): Promise<void> {
  const config = loadConfig();
  const workerId = processWorkerId(config.WORKER_ID);
  const database = createDatabase(config.DATABASE_URL, databaseOptions(config));
  await migrate(database);

  const providers = new ProviderRegistry();
  // Canned answers for the offline demo and tests; a production worker must not offer them as models.
  if (config.NODE_ENV !== "production") {
    providers.register(new ScriptedResearchProvider()).register(new ScriptedToolResearchProvider());
  }
  if (config.GEMINI_API_KEY) {
    providers.register(new GeminiProvider({
      apiKey: config.GEMINI_API_KEY,
      model: config.GEMINI_MODEL,
    }));
  }
  if (config.GROQ_API_KEY) {
    providers.register(new GroqProvider({
      apiKey: config.GROQ_API_KEY,
      model: config.GROQ_MODEL,
    }));
  }
  // read-source is a PURE fixed-corpus lookup used by the tool-research evaluation workload.
  const harness = new AgentHarness(providers, new ToolRegistry().register(readSourceTool));

  const worker = createOperationWorker({
    database,
    connection: redisConnection(config.REDIS_URL),
    workerId,
    leaseMs: config.OPERATION_LEASE_MS,
    attemptTimeoutMs: config.ATTEMPT_TIMEOUT_MS,
    heartbeatMs: config.LEASE_HEARTBEAT_MS,
    concurrency: config.WORKER_CONCURRENCY,
    harness,
    limits: limitDefaults(config),
    ...(options.faultHooks ? { faultHooks: options.faultHooks } : {}),
  });

  worker.on("completed", (job, result) => {
    console.log("Operation delivery completed", { jobId: job.id, result });
  });
  worker.on("failed", (job, error) => {
    console.error("Operation delivery failed", { jobId: job?.id, error });
  });
  // Without a listener, a Redis connection error would terminate the worker process.
  worker.on("error", (error) => {
    console.error("Operation worker error", error);
  });
  console.log(`AgentFlow worker ${workerId} started`);

  // Advisory readiness for the operations UI only; execution never reads it.
  const heartbeat = startHeartbeat({
    providers: advertisedProviders(providers, {
      gemini: [config.GEMINI_MODEL],
      groq: [config.GROQ_MODEL],
      "scripted-research": ["cloud-comparison-scripted-v1"],
      "scripted-tool-research": ["tool-research-scripted-v1"],
    }),
    write: (advertised) => recordWorkerHeartbeat(database, { workerId, providers: advertised }),
  });

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down AgentFlow worker`);
    heartbeat.stop();
    await worker.close();
    await database.end();
    await telemetry.shutdown();
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
