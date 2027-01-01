import { ensureAdminUser, readCredentials } from "./auth.js";
import { telemetry } from "./instrumentation.js";
import { accountOptions, allowedModels, databaseOptions, limitDefaults, loadConfig, pluginModules, trustedProxies } from "@agentflow/config";
import { createDatabase, migrate } from "@agentflow/db";
import { loadPlugins } from "@agentflow/plugins";
import { modelPriceTableSchema, queueName } from "@agentflow/shared";
import { Queue } from "bullmq";
import { createApp } from "./app.js";
import { smtpMailer } from "./mailer.js";
import { createOidcClient } from "./oidc.js";
import { createOutboxDispatcher } from "./outbox.js";
import { redisConnection } from "./redis.js";
import { playwrightReportRenderer } from "./report-pdf.js";
import { createRecoveryScheduler } from "./scheduler.js";
import { createWebhookSender } from "./webhooks.js";

const config = loadConfig();
const credentials = readCredentials();
if (credentials.length === 0 && !config.AGENTFLOW_ADMIN_PASSWORD) {
  throw new Error("Configure AGENTFLOW_AUTH_CREDENTIALS or AGENTFLOW_ADMIN_PASSWORD before starting the API");
}
// Report PDFs and links in emails open the console; outside production it defaults to the Vite dev server.
const webUrl = config.AGENTFLOW_WEB_URL ?? (config.NODE_ENV === "production" ? undefined : "http://localhost:4173");
const accounts = accountOptions(config, webUrl);
const plugins = await loadPlugins(pluginModules(config), (specifier) => import(specifier), { production: config.NODE_ENV === "production" });
const database = createDatabase(config.DATABASE_URL, databaseOptions(config));
await migrate(database);
await ensureAdminUser(database, config.AGENTFLOW_ADMIN_PASSWORD, config.AGENTFLOW_ADMIN_USERNAME);

const queue = new Queue(queueName, { connection: redisConnection(config.REDIS_URL) });
// Redis outages surface here; PostgreSQL outbox rows remain the durable dispatch intent.
queue.on("error", (error) => {
  console.error("Operation queue connection error", error);
});
const defaults = limitDefaults(config);
const dispatcher = createOutboxDispatcher(database, queue, config.OUTBOX_POLL_MS, defaults);
const scheduler = createRecoveryScheduler(
  database,
  config.SCHEDULER_POLL_MS,
  config.DISPATCH_RECOVERY_MS,
  queue,
);
const webhooks = config.AGENTFLOW_WEBHOOK_KEY ? createWebhookSender(database, config.AGENTFLOW_WEBHOOK_KEY) : undefined;
const modelPrices = modelPriceTableSchema.parse(config.AGENTFLOW_MODEL_PRICES ?? {});
const models = allowedModels(config);
const trustProxy = trustedProxies(config);
const app = createApp(database, queue, credentials, {
  plugins,
  modelPrices,
  reportPdf: playwrightReportRenderer(webUrl),
  accounts: {
    signUp: accounts.signUp,
    ...(accounts.webUrl ? { webUrl: accounts.webUrl } : {}),
    ...(accounts.smtp ? { mailer: smtpMailer(accounts.smtp) } : {}),
    ...(accounts.oidc ? { oidc: { client: createOidcClient(accounts.oidc), name: accounts.oidc.name } } : {}),
  },
  requestsPerMinute: config.AGENTFLOW_MAX_REQUESTS_PER_MINUTE,
  runLimits: {
    ...defaults,
    maxTokens: config.AGENTFLOW_MAX_RUN_TOKENS,
    ...(models ? { allowedModels: models } : {}),
  },
  ...(config.AGENTFLOW_WEBHOOK_KEY ? { webhookKey: config.AGENTFLOW_WEBHOOK_KEY } : {}),
  ...(trustProxy === undefined ? {} : { trustProxy }),
});
const onListening = () => console.log(`AgentFlow API listening on ${config.API_HOST ?? "all interfaces"}, port ${config.API_PORT}`);
const server = config.API_HOST ? app.listen(config.API_PORT, config.API_HOST, onListening) : app.listen(config.API_PORT, onListening);
server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${config.API_PORT} is already in use. Check if Docker container agentflow-api-1 or another process is occupying it.`);
  } else {
    console.error("AgentFlow API server error:", error);
  }
  process.exit(1);
});
dispatcher.start();
scheduler.start();
webhooks?.start();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down AgentFlow API`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all([scheduler.stop(), webhooks?.stop()]);
  await dispatcher.stop();
  await database.end();
  await telemetry.shutdown();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
