// Pure configuration of the demo: CLI flags, fault plans and the child-process environment.
// Kept free of I/O so tests/unit/demo.test.ts can check every decision the demo makes.
import { createHash } from "node:crypto";

export type ActNumber = 1 | 2 | 3 | 4;
export const allActs: readonly ActNumber[] = [1, 2, 3, 4];

export interface DemoOptions {
  /** Rehearsal: no Enter prompts, approvals submitted by the demo, exit code reports the checks. */
  auto: boolean;
  acts: ReadonlySet<ActNumber>;
  /** Keep earlier demo runs (e.g. tonight's rehearsal) instead of resetting the demo database. */
  keepData: boolean;
  /** Pass GEMINI_API_KEY / GROQ_API_KEY through to the worker; off by default (offline). */
  live: boolean;
  apiPort: number;
  webPort: number;
  databaseUrl: string;
  redisUrl: string;
}

export class DemoUsageError extends Error {}

export const demoHelp = `pnpm demo [options]

  --auto         rehearsal: run every act unattended and exit non-zero if any check fails
  --acts 1,2,3,4 which acts to run (default: all)
  --keep-data    keep earlier demo runs instead of resetting the demo database
  --live         let the worker use GEMINI_API_KEY / GROQ_API_KEY (default: offline, scripted)
  --help         show this help`;

export function parseDemoArgs(argv: readonly string[], env: Record<string, string | undefined> = {}): DemoOptions | "help" {
  const options: DemoOptions = {
    auto: false,
    acts: new Set(allActs),
    keepData: false,
    live: false,
    apiPort: Number(env.DEMO_API_PORT ?? 3200),
    webPort: Number(env.DEMO_WEB_PORT ?? 4200),
    databaseUrl: env.DEMO_DATABASE_URL ?? "postgresql://agentflow:agentflow@localhost:5432/agentflow_demo",
    redisUrl: env.DEMO_REDIS_URL ?? "redis://localhost:6379/2",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") return "help";
    else if (arg === "--auto") options.auto = true;
    else if (arg === "--keep-data") options.keepData = true;
    else if (arg === "--live") options.live = true;
    else if (arg === "--acts" || arg.startsWith("--acts=")) {
      const value = arg.includes("=") ? arg.slice("--acts=".length) : argv[(index += 1)];
      if (!value) throw new DemoUsageError("--acts needs a list, e.g. --acts 1,2,3");
      const acts = value.split(",").map((part) => Number(part.trim()));
      if (acts.length === 0 || acts.some((act) => !allActs.includes(act as ActNumber))) {
        throw new DemoUsageError(`--acts takes numbers from 1 to 4, got "${value}"`);
      }
      options.acts = new Set(acts as ActNumber[]);
    } else {
      throw new DemoUsageError(`Unknown option "${arg}"\n\n${demoHelp}`);
    }
  }
  for (const [name, port] of [["DEMO_API_PORT", options.apiPort], ["DEMO_WEB_PORT", options.webPort]] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new DemoUsageError(`${name} must be a port number`);
  }
  const databaseName = new URL(options.databaseUrl).pathname.slice(1);
  if (!/(?:_|-)demo$/.test(databaseName)) {
    // The demo truncates its database on every start; never let it point at real data.
    throw new DemoUsageError(`Refusing to use database "${databaseName}": the demo database name must end in _demo`);
  }
  return options;
}

/* -------------------------------------------------------------- Fault plans */
export interface DemoFault {
  id: string;
  hook: "before-operation" | "after-llm-journal-commit" | "after-receiver-commit";
  action: "crash" | "transient-error" | "timeout";
  operationId: string;
  occurrence: number;
  repeat?: number;
}

/** Act 1: the worker dies after analyze-features' LLM response is journalled, before its checkpoint. */
export const crashAfterLlmResponse: DemoFault = {
  id: "demo-act1-crash-after-llm-response", hook: "after-llm-journal-commit", action: "crash",
  operationId: "analyze-features", occurrence: 1,
};

/** Act 3: the receiver commits the publication, then the worker dies before its own checkpoint. */
export const crashAfterReceiverCommit: DemoFault = {
  id: "demo-act3-crash-after-receiver-commit", hook: "after-receiver-commit", action: "crash",
  operationId: "publish-report", occurrence: 1,
};

/** Act 4: one read timeout, then two transient 503s (the step allows three attempts). */
export const failureClassFaults: readonly DemoFault[] = [
  { id: "demo-act4-timeout", hook: "before-operation", action: "timeout", operationId: "search-azure", occurrence: 1 },
  { id: "demo-act4-transient", hook: "before-operation", action: "transient-error", operationId: "analyze-pricing", occurrence: 1, repeat: 2 },
];

/**
 * Fault plans for the successive workers of the Acts 1–3 run. A worker that crashes is replaced by
 * one with the next plan; the last plan is always empty, so the run can always finish.
 */
export function runAWorkerPlans(acts: ReadonlySet<ActNumber>): DemoFault[][] {
  const plans: DemoFault[][] = [];
  if (acts.has(1)) plans.push([crashAfterLlmResponse]);
  if (acts.has(3)) plans.push([crashAfterReceiverCommit]);
  plans.push([]);
  return plans;
}

export const usesRunA = (acts: ReadonlySet<ActNumber>) => acts.has(1) || acts.has(2) || acts.has(3);

/* ------------------------------------------------------------- Environment */
export const demoAdmin = { username: "admin", password: "agentflow-demo" } as const;
/** Publicly known, like eval:demo's token; safe only because the demo API binds to 127.0.0.1. */
export const demoToken = "agentflow-demo-mode-token-0123456789abcdef";
/** The dashboard account's owner id, so runs started with the token appear for the admin login. */
export const demoOwnerId = "acceptance-owner";

export const demoTimings = {
  OPERATION_LEASE_MS: "3000",
  LEASE_HEARTBEAT_MS: "1000",
  SCHEDULER_POLL_MS: "500",
  OUTBOX_POLL_MS: "200",
  DISPATCH_RECOVERY_MS: "2000",
} as const;

const providerKeys = ["GEMINI_API_KEY", "GROQ_API_KEY"] as const;

/** Environment for the API and worker processes. */
export function demoEnvironment(options: DemoOptions, base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  // Empty, not deleted: packages/config loads .env itself, and .env never overrides a variable that is
  // already set, so "" is what keeps a key from .env out of the worker ("" parses as unset).
  if (!options.live) for (const key of providerKeys) env[key] = "";
  delete env.AGENTFLOW_FAULT_PLAN;
  return {
    ...env,
    NODE_ENV: "development",
    DATABASE_URL: options.databaseUrl,
    REDIS_URL: options.redisUrl,
    API_PORT: String(options.apiPort),
    API_HOST: "127.0.0.1",
    AGENTFLOW_WEB_URL: `http://localhost:${options.webPort}`,
    AGENTFLOW_ADMIN_USERNAME: demoAdmin.username,
    AGENTFLOW_ADMIN_PASSWORD: demoAdmin.password,
    AGENTFLOW_AUTH_CREDENTIALS: JSON.stringify([{
      id: demoOwnerId,
      tokenHash: createHash("sha256").update(demoToken).digest("hex"),
      roles: ["research-reviewer", "operator"],
    }]),
    ...demoTimings,
  };
}

export function workerEnvironment(base: Record<string, string>, plan: readonly DemoFault[], workerId: string): Record<string, string> {
  const env: Record<string, string> = { ...base, WORKER_ID: workerId };
  if (plan.length > 0) env.AGENTFLOW_FAULT_PLAN = JSON.stringify(plan);
  return env;
}
