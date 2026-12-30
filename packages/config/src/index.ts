import { z } from "zod";

if (typeof process !== "undefined" && typeof (process as unknown as { loadEnvFile?: (path?: string) => void }).loadEnvFile === "function") {
  for (const envPath of [".env", "../../.env", "../.env"]) {
    try {
      (process as unknown as { loadEnvFile: (path: string) => void }).loadEnvFile(envPath);
      break;
    } catch {
      // .env file is optional
    }
  }
}

const runtimeProcess = (globalThis as {
  process?: {
    env?: Record<string, string | undefined>;
    pid?: number;
  };
}).process;

const optionalUrl = z.preprocess(
  (value) => (value === "" ? undefined : value),
  z.string().url().optional(),
);

const optionalCount = z.preprocess((value) => (value === "" ? undefined : value), z.coerce.number().int().positive().optional());

/** A comma-separated list; empty = unset. */
const optionalList = z.preprocess(
  (value) => {
    if (typeof value !== "string") return value;
    const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
    return entries.length === 0 ? undefined : entries;
  },
  z.array(z.string()).optional(),
);

const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url().default("postgresql://agentflow:agentflow@localhost:5432/agentflow"),
  TEST_DATABASE_URL: optionalUrl,
  // Limits on each process's PostgreSQL pool. 0 turns a timeout off.
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(500).default(10),
  DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),
  DATABASE_LOCK_TIMEOUT_MS: z.coerce.number().int().min(0).default(10_000),
  DATABASE_IDLE_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(0).default(60_000),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  // Interface the API binds to; unset = all interfaces (Node's default). The demo uses 127.0.0.1.
  API_HOST: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional()),
  WORKER_ID: z.string().min(1).default(`worker-${runtimeProcess?.pid ?? "unknown"}`),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().max(32).default(2),
  OPERATION_LEASE_MS: z.coerce.number().int().min(1_000).default(15_000),
  ATTEMPT_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(60_000),
  LEASE_HEARTBEAT_MS: z.coerce.number().int().min(100).default(5_000),
  OUTBOX_POLL_MS: z.coerce.number().int().min(10).default(100),
  SCHEDULER_POLL_MS: z.coerce.number().int().min(100).default(2_000),
  DISPATCH_RECOVERY_MS: z.coerce.number().int().min(1_000).default(10_000),
  OTEL_SERVICE_NAME: z.string().min(1).default("agentflow"),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl,
  GEMINI_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  GEMINI_MODEL: z.string().min(1).default("gemini-3.5-flash"),
  GROQ_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  GROQ_MODEL: z.string().min(1).default("openai/gpt-oss-120b"),
  // Operator-supplied model prices for run cost budgets (brief §2.5), as JSON:
  // {"<provider>/<model>": {"inputPer1M": n, "cachedInputPer1M"?: n, "outputPer1M": n}}.
  // Shape is validated by the API with @agentflow/shared's modelPriceTableSchema.
  AGENTFLOW_MODEL_PRICES: z.preprocess((value) => {
    if (value === undefined || value === "") return undefined;
    try {
      return JSON.parse(String(value)) as unknown;
    } catch {
      return value;
    }
  }, z.record(z.string(), z.unknown()).optional()),
  // Web console origin the API's headless browser opens to render report PDFs.
  AGENTFLOW_WEB_URL: optionalUrl,
  // Ceilings on what one caller can start or send. They protect the operator's provider bill.
  AGENTFLOW_MAX_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(600),
  AGENTFLOW_MAX_OPEN_RUNS: z.coerce.number().int().positive().default(100),
  // Per environment; unset = unlimited. The API and every worker must have the same values.
  AGENTFLOW_MAX_RUNNING_STEPS: optionalCount,
  AGENTFLOW_MAX_DAILY_TOKENS: optionalCount,
  AGENTFLOW_MAX_RUN_TOKENS: z.coerce.number().int().positive().max(1_000_000_000).default(1_000_000),
  // "<provider>/<model>" or "<provider>/*". Unset allows any model outside production, and only
  // GEMINI_MODEL and GROQ_MODEL in production.
  AGENTFLOW_ALLOWED_MODELS: optionalList,
  // Reverse proxies allowed to set X-Forwarded-For: a hop count ("1") or a list of addresses.
  // Unset = none, so a client cannot choose the address it is throttled by.
  AGENTFLOW_TRUST_PROXY: optionalList,
  AGENTFLOW_ADMIN_USERNAME: z.string().min(1).max(100).default("admin"),
  AGENTFLOW_ADMIN_PASSWORD: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
}).superRefine((environment, context) => {
  for (const entry of environment.AGENTFLOW_ALLOWED_MODELS ?? []) {
    if (!/^[^/\s]+\/\S+$/.test(entry)) {
      context.addIssue({ code: "custom", path: ["AGENTFLOW_ALLOWED_MODELS"], message: `"${entry}" is not <provider>/<model>` });
    }
  }
  if (environment.LEASE_HEARTBEAT_MS >= environment.OPERATION_LEASE_MS) {
    context.addIssue({
      code: "custom",
      path: ["LEASE_HEARTBEAT_MS"],
      message: "LEASE_HEARTBEAT_MS must be less than OPERATION_LEASE_MS",
    });
  }
});

export type AgentFlowConfig = z.infer<typeof environmentSchema>;

export function loadConfig(
  environment: Record<string, string | undefined> = runtimeProcess?.env ?? {},
): AgentFlowConfig {
  if (environment.NODE_ENV === "production") {
    // The defaults name a local server with a published password; production must never fall back to them.
    const missing = ["DATABASE_URL", "REDIS_URL"].filter((name) => !environment[name]);
    if (missing.length > 0) throw new Error(`Invalid AgentFlow configuration: set ${missing.join(" and ")} in production`);
  }
  const parsed = environmentSchema.safeParse(environment);
  if (!parsed.success) {
    throw new Error(`Invalid AgentFlow configuration: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** The pool limits, in the shape createDatabase takes. */
export function databaseOptions(config: AgentFlowConfig) {
  return {
    poolMax: config.DATABASE_POOL_MAX,
    connectTimeoutMs: config.DATABASE_CONNECT_TIMEOUT_MS,
    statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
    lockTimeoutMs: config.DATABASE_LOCK_TIMEOUT_MS,
    idleTransactionTimeoutMs: config.DATABASE_IDLE_TRANSACTION_TIMEOUT_MS,
  };
}

/** The models runs may use, or undefined for any. */
export function allowedModels(config: AgentFlowConfig): string[] | undefined {
  if (config.AGENTFLOW_ALLOWED_MODELS) return config.AGENTFLOW_ALLOWED_MODELS;
  return config.NODE_ENV === "production" ? [`gemini/${config.GEMINI_MODEL}`, `groq/${config.GROQ_MODEL}`] : undefined;
}

/** Express's `trust proxy` value. */
export function trustedProxies(config: AgentFlowConfig): number | string[] | undefined {
  const entries = config.AGENTFLOW_TRUST_PROXY;
  return entries?.length === 1 && /^\d+$/.test(entries[0]!) ? Number(entries[0]) : entries;
}

/** What an environment without limits of its own gets. */
export function limitDefaults(config: Pick<AgentFlowConfig, "AGENTFLOW_MAX_OPEN_RUNS" | "AGENTFLOW_MAX_RUNNING_STEPS" | "AGENTFLOW_MAX_DAILY_TOKENS">) {
  return {
    maxOpenRuns: config.AGENTFLOW_MAX_OPEN_RUNS,
    ...(config.AGENTFLOW_MAX_RUNNING_STEPS === undefined ? {} : { maxRunningSteps: config.AGENTFLOW_MAX_RUNNING_STEPS }),
    ...(config.AGENTFLOW_MAX_DAILY_TOKENS === undefined ? {} : { maxTokensPerDay: config.AGENTFLOW_MAX_DAILY_TOKENS }),
  };
}
