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

const optionalText = z.preprocess((value) => (value === "" ? undefined : value), z.string().min(1).optional());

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
  // Package names or absolute paths, or "none". Unset = the reference workflow outside production, nothing in it.
  AGENTFLOW_PLUGINS: optionalList,
  // Reverse proxies allowed to set X-Forwarded-For: a hop count ("1") or a list of addresses.
  // Unset = none, so a client cannot choose the address it is throttled by.
  AGENTFLOW_TRUST_PROXY: optionalList,
  // Accounts. The API checks how these fit together (`accountOptions`).
  // Who may create an account without an invitation: "password" (by email), "oidc", or both. Unset = nobody.
  AGENTFLOW_SIGN_UP: z.preprocess(
    (value) => (typeof value === "string" ? value.split(",").map((entry) => entry.trim()).filter(Boolean) : value),
    z.array(z.enum(["password", "oidc"])).default([]),
  ),
  // Email domains sign-up is open to. Unset = any.
  AGENTFLOW_SIGN_UP_DOMAINS: optionalList,
  // smtp://user:password@host:587 or smtps://user:password@host
  AGENTFLOW_SMTP_URL: optionalUrl,
  AGENTFLOW_MAIL_FROM: optionalText,
  AGENTFLOW_OIDC_ISSUER: optionalUrl,
  AGENTFLOW_OIDC_CLIENT_ID: optionalText,
  AGENTFLOW_OIDC_CLIENT_SECRET: optionalText,
  // What the sign-in button calls the provider.
  AGENTFLOW_OIDC_NAME: z.preprocess((value) => (value === "" ? undefined : value), z.string().max(40).default("single sign-on")),
  // Where the provider sends people back to. Unset = AGENTFLOW_WEB_URL + /api/auth/oidc/callback.
  AGENTFLOW_OIDC_REDIRECT_URL: optionalUrl,
  // Turns webhooks on. Every endpoint's signing secret is derived from it, so a new value invalidates them all.
  AGENTFLOW_WEBHOOK_KEY: z.preprocess((value) => (value === "" ? undefined : value), z.string().min(32).optional()),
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

/** The plugins to load. */
export function pluginModules(config: AgentFlowConfig): string[] {
  const listed = config.AGENTFLOW_PLUGINS;
  if (listed) return listed.length === 1 && listed[0] === "none" ? [] : listed;
  return config.NODE_ENV === "production" ? [] : ["@agentflow/research"];
}

/** Express's `trust proxy` value. */
export function trustedProxies(config: AgentFlowConfig): number | string[] | undefined {
  const entries = config.AGENTFLOW_TRUST_PROXY;
  return entries?.length === 1 && /^\d+$/.test(entries[0]!) ? Number(entries[0]) : entries;
}

export interface AccountOptions {
  /** The console's address, without a trailing slash. Links in emails open it. */
  webUrl?: string;
  signUp: { password: boolean; oidc: boolean; domains?: string[] };
  smtp?: { url: string; from: string; requireTls: boolean };
  oidc?: { issuer: string; clientId: string; clientSecret?: string; name: string; redirectUrl: string };
}

const isLoopback = (url: string) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);

/** Sign-up, email and sign-in through a provider. Throws if a part is switched on without what it needs. */
export function accountOptions(config: AgentFlowConfig, webUrl = config.AGENTFLOW_WEB_URL): AccountOptions {
  const problems: string[] = [];
  const needs = (condition: unknown, problem: string) => { if (!condition) problems.push(problem); };
  const { AGENTFLOW_SMTP_URL: smtpUrl, AGENTFLOW_MAIL_FROM: from, AGENTFLOW_OIDC_ISSUER: issuer, AGENTFLOW_OIDC_CLIENT_ID: clientId } = config;
  const signUp = config.AGENTFLOW_SIGN_UP;
  if (smtpUrl) {
    needs(/^smtps?:$/.test(new URL(smtpUrl).protocol), "AGENTFLOW_SMTP_URL must start with smtp:// or smtps://");
    needs(from, "AGENTFLOW_SMTP_URL needs AGENTFLOW_MAIL_FROM");
    needs(webUrl, "AGENTFLOW_SMTP_URL needs AGENTFLOW_WEB_URL, which the links in emails open");
  }
  if (issuer) {
    needs(clientId, "AGENTFLOW_OIDC_ISSUER needs AGENTFLOW_OIDC_CLIENT_ID");
    needs(webUrl, "AGENTFLOW_OIDC_ISSUER needs AGENTFLOW_WEB_URL");
    needs(issuer.startsWith("https://") || isLoopback(issuer), "AGENTFLOW_OIDC_ISSUER must use https");
  }
  needs(!signUp.includes("password") || smtpUrl, "AGENTFLOW_SIGN_UP=password needs AGENTFLOW_SMTP_URL, to confirm addresses");
  needs(!signUp.includes("oidc") || issuer, "AGENTFLOW_SIGN_UP=oidc needs AGENTFLOW_OIDC_ISSUER");
  // Everyone who signs up gets an organisation whose runs use the operator's provider keys.
  needs(signUp.length === 0 || config.AGENTFLOW_MAX_DAILY_TOKENS, "AGENTFLOW_SIGN_UP needs AGENTFLOW_MAX_DAILY_TOKENS, or strangers could spend without limit");
  if (problems.length > 0) throw new Error(`Invalid AgentFlow configuration: ${problems.join("; ")}`);
  const base = webUrl?.replace(/\/+$/, "");
  return {
    ...(base ? { webUrl: base } : {}),
    signUp: {
      password: signUp.includes("password"), oidc: signUp.includes("oidc"),
      ...(config.AGENTFLOW_SIGN_UP_DOMAINS ? { domains: config.AGENTFLOW_SIGN_UP_DOMAINS.map((domain) => domain.toLowerCase().replace(/^@/, "")) } : {}),
    },
    ...(smtpUrl ? { smtp: { url: smtpUrl, from: from!, requireTls: config.NODE_ENV === "production" && !isLoopback(smtpUrl) } } : {}),
    ...(issuer ? { oidc: {
      issuer, clientId: clientId!, name: config.AGENTFLOW_OIDC_NAME,
      ...(config.AGENTFLOW_OIDC_CLIENT_SECRET ? { clientSecret: config.AGENTFLOW_OIDC_CLIENT_SECRET } : {}),
      redirectUrl: config.AGENTFLOW_OIDC_REDIRECT_URL ?? `${base}/api/auth/oidc/callback`,
    } } : {}),
  };
}

/** What an environment without limits of its own gets. */
export function limitDefaults(config: Pick<AgentFlowConfig, "AGENTFLOW_MAX_OPEN_RUNS" | "AGENTFLOW_MAX_RUNNING_STEPS" | "AGENTFLOW_MAX_DAILY_TOKENS">) {
  return {
    maxOpenRuns: config.AGENTFLOW_MAX_OPEN_RUNS,
    ...(config.AGENTFLOW_MAX_RUNNING_STEPS === undefined ? {} : { maxRunningSteps: config.AGENTFLOW_MAX_RUNNING_STEPS }),
    ...(config.AGENTFLOW_MAX_DAILY_TOKENS === undefined ? {} : { maxTokensPerDay: config.AGENTFLOW_MAX_DAILY_TOKENS }),
  };
}
