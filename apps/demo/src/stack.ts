// The demo's own AgentFlow stack: an isolated database and Redis DB, the API, one supervised
// worker at a time, and the web console. Child output goes to log files, not the presenter's terminal.
import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { queueName } from "@agentflow/shared";
import { Queue, type ConnectionOptions } from "bullmq";
import { workerEnvironment, type DemoFault, type DemoOptions } from "./options.js";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const logDir = join(repoRoot, "test-results", "demo");
/** Child process ids of the running demo, so a demo whose terminal was closed can be cleaned up next time. */
const pidFile = join(logDir, "pids.json");

function recordPid(pid: number | undefined): void {
  if (pid === undefined) return;
  mkdirSync(logDir, { recursive: true });
  const pids = existsSync(pidFile) ? (JSON.parse(readFileSync(pidFile, "utf8")) as number[]) : [];
  writeFileSync(pidFile, JSON.stringify([...pids, pid]));
}

/** Stops processes an earlier demo left behind (terminal closed instead of Ctrl+C). */
async function reapPreviousDemo(): Promise<boolean> {
  if (!existsSync(pidFile)) return false;
  const pids = JSON.parse(readFileSync(pidFile, "utf8")) as number[];
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  rmSync(pidFile, { force: true });
  await sleep(1_000);
  return pids.length > 0;
}

export function forgetPids(): void {
  rmSync(pidFile, { force: true });
}

export class PreflightError extends Error {}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function redisConnection(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    ...(url.pathname.length > 1 ? { db: Number(url.pathname.slice(1)) } : {}),
    // Fail fast in preflight instead of retrying forever.
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  };
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

const dockerHint = "Start them with:  docker compose up -d postgres redis";

/** Checks everything the demo needs before touching anything, with an actionable message for each. */
export async function preflight(options: DemoOptions): Promise<void> {
  const adminUrl = new URL(options.databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = createDatabase(adminUrl.toString());
  try {
    await admin.query("SELECT 1");
  } catch (error) {
    throw new PreflightError(`PostgreSQL is not reachable at ${adminUrl.host} (${(error as Error).message}).\n${dockerHint}`);
  } finally {
    await admin.end().catch(() => undefined);
  }
  const queue = new Queue(`${queueName}-preflight`, { connection: redisConnection(options.redisUrl) });
  try {
    await Promise.race([
      queue.waitUntilReady(),
      sleep(3_000).then(() => { throw new Error("timed out"); }),
    ]);
  } catch (error) {
    throw new PreflightError(`Redis is not reachable at ${new URL(options.redisUrl).host} (${(error as Error).message}).\n${dockerHint}`);
  } finally {
    await queue.close().catch(() => undefined);
  }
  const ports = [["API", options.apiPort], ["web console", options.webPort]] as const;
  // Only when a demo port is busy: the likely cause is an earlier demo whose terminal was closed.
  if (!(await portFree(options.apiPort)) || !(await portFree(options.webPort))) await reapPreviousDemo();
  for (const [label, port] of ports) {
    if (!(await portFree(port))) {
      throw new PreflightError(`Port ${port} (demo ${label}) is in use. Stop whatever holds it (an earlier demo?) and retry.`);
    }
  }
}

/** Creates and migrates the demo database; unless keepData, empties it and the demo queue. */
export async function prepareData(options: DemoOptions): Promise<void> {
  const databaseName = new URL(options.databaseUrl).pathname.slice(1);
  const adminUrl = new URL(options.databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = createDatabase(adminUrl.toString());
  try {
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [databaseName]);
    if (exists.rowCount === 0) await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally {
    await admin.end();
  }
  const database = createDatabase(options.databaseUrl);
  try {
    await migrate(database);
    if (!options.keepData) {
      await database.query(`
        TRUNCATE research_sources, tool_executions, idempotency_records, controlled_publication_effects,
          approvals, audit_events, outbox, checkpoints, step_attempts, workflow_steps,
          workflow_runs, workflow_versions, workflows, web_sessions, worker_heartbeats CASCADE
      `);
    }
  } finally {
    await database.end();
  }
  if (!options.keepData) {
    const queue = new Queue(queueName, { connection: redisConnection(options.redisUrl) });
    await queue.obliterate({ force: true });
    await queue.close();
  }
}

export function openDatabase(options: DemoOptions): Database {
  return createDatabase(options.databaseUrl);
}

/* ---------------------------------------------------------------- Processes */
interface Managed { name: string; child: ChildProcess; exited: Promise<number | null>; intentional: boolean }

function launch(name: string, args: string[], env: Record<string, string>, cwd = repoRoot): Managed {
  mkdirSync(logDir, { recursive: true });
  const log = createWriteStream(join(logDir, `${name}.log`), { flags: "a" });
  log.write(`\n--- ${new Date().toISOString()} start ${name}\n`);
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  recordPid(child.pid);
  child.stdout?.pipe(log, { end: false });
  child.stderr?.pipe(log, { end: false });
  const managed: Managed = {
    name,
    child,
    intentional: false,
    exited: new Promise((done) => child.once("exit", (code) => { log.write(`--- exit ${code}\n`); done(code); })),
  };
  return managed;
}

async function waitForHttp(url: string, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  throw new PreflightError(`${label} did not come up within ${Math.round(timeoutMs / 1000)} s; see ${logDir}`);
}

async function kill(managed: Managed | null): Promise<void> {
  if (!managed || managed.child.exitCode !== null || managed.child.signalCode !== null) return;
  managed.intentional = true;
  managed.child.kill("SIGKILL");
  await managed.exited;
}

/**
 * One API, one worker (replaced on crash with the next queued fault plan) and the web console.
 * `onWorkerCrash` is told about each unplanned worker death before its replacement starts.
 */
export class DemoStack {
  private api: Managed | null = null;
  private worker: Managed | null = null;
  private web: Managed | null = null;
  private workerCount = 0;
  private currentPlan: readonly DemoFault[] = [];
  private nextPlans: DemoFault[][] = [];
  private stopped = false;
  onWorkerCrash: (plan: readonly DemoFault[], next: readonly DemoFault[]) => void = () => undefined;

  constructor(private readonly options: DemoOptions, private readonly env: Record<string, string>) {}

  get apiUrl() { return `http://127.0.0.1:${this.options.apiPort}`; }
  get webUrl() { return `http://localhost:${this.options.webPort}`; }

  async startApi(): Promise<void> {
    this.api = launch("api", ["--import", "tsx", "apps/api/src/main.ts"], this.env);
    await waitForHttp(`${this.apiUrl}/health`, 60_000, "The API");
  }

  async stopApi(): Promise<void> {
    await kill(this.api);
    this.api = null;
  }

  async startWeb(): Promise<void> {
    const require = createRequire(join(repoRoot, "apps/web/package.json"));
    const viteBin = join(dirname(require.resolve("vite/package.json")), "bin", "vite.js");
    this.web = launch("web", [viteBin], {
      ...this.env,
      AGENTFLOW_WEB_PORT: String(this.options.webPort),
      AGENTFLOW_API_PROXY_TARGET: this.apiUrl,
    }, join(repoRoot, "apps/web"));
    await waitForHttp(this.webUrl, 60_000, "The web console");
  }

  /** Replaces the worker: `plan` now, then each of `next` after successive crashes, then a clean one. */
  async startWorker(plan: readonly DemoFault[], next: DemoFault[][] = []): Promise<void> {
    await kill(this.worker);
    this.currentPlan = plan;
    this.nextPlans = next;
    this.spawnWorker();
  }

  /** Kills the worker as a fault would (no replacement yet). */
  async killWorker(): Promise<void> {
    await kill(this.worker);
    this.worker = null;
  }

  /** Starts a worker again with the plan the killed one had (its faults have not fired yet). */
  async restartWorker(): Promise<void> {
    await this.startWorker(this.currentPlan, this.nextPlans);
  }

  get workerPlan(): readonly DemoFault[] { return this.currentPlan; }

  private spawnWorker(): void {
    this.workerCount += 1;
    const managed = launch(`worker-${this.workerCount}`, ["--import", "tsx", "packages/evaluation/src/worker-main.ts"],
      workerEnvironment(this.env, this.currentPlan, `demo-worker-${this.workerCount}`));
    this.worker = managed;
    void managed.exited.then(() => {
      if (managed.intentional || this.stopped || this.worker !== managed) return;
      // An injected crash: the supervisor starts a replacement, like a process manager would.
      const crashed = this.currentPlan;
      this.currentPlan = this.nextPlans.shift() ?? [];
      this.onWorkerCrash(crashed, this.currentPlan);
      this.spawnWorker();
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([kill(this.worker), kill(this.api), kill(this.web)]);
    forgetPids();
  }
}
