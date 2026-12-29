import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { createServer, connect, type AddressInfo, type Server, type Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createDatabase, migrate, type Database } from "@agentflow/db";
import { build } from "esbuild";

const run = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));

export async function docker(...args: string[]): Promise<string> {
  return (await run("docker", args)).stdout.trim();
}

export async function until(check: () => Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms: ${what}`);
    await delay(100);
  }
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * PostgreSQL and Redis containers that belong to this harness run and are removed with it, so a
 * scenario can restart or flush them without touching anyone's data. Both keep their data on the
 * container's own volume, with the same images and settings as docker-compose.yml.
 */
export class Services {
  /** Containers of measured processes, so that an interrupted run removes them too. */
  readonly processes = new Set<string>();

  private constructor(readonly postgres: string, readonly postgresPort: number, readonly redis: string, readonly redisPort: number) {}

  static async start(): Promise<Services> {
    const id = randomUUID().slice(0, 8);
    const [postgresPort, redisPort] = [await freePort(), await freePort()];
    const services = new Services(`agentflow-load-pg-${id}`, postgresPort, `agentflow-load-redis-${id}`, redisPort);
    try {
      await Promise.all([
        docker("run", "-d", "--name", services.postgres, "-p", `127.0.0.1:${postgresPort}:5432`,
          "-e", "POSTGRES_USER=agentflow", "-e", "POSTGRES_PASSWORD=agentflow", "postgres:17-alpine", "-c", "max_connections=200"),
        docker("run", "-d", "--name", services.redis, "-p", `127.0.0.1:${redisPort}:6379`,
          "redis:7-alpine", "redis-server", "--appendonly", "yes", "--maxmemory-policy", "noeviction"),
      ]);
      await services.ready();
      return services;
    } catch (error) {
      await services.remove();
      throw error;
    }
  }

  async ready(): Promise<void> {
    // The first start of the PostgreSQL image runs a temporary server that only listens on its socket.
    await until(async () => (await docker("exec", this.postgres, "pg_isready", "-h", "127.0.0.1", "-U", "agentflow")).includes("accepting"), 60_000, "PostgreSQL");
    await until(async () => (await docker("exec", this.redis, "redis-cli", "ping")) === "PONG", 60_000, "Redis");
  }

  databaseUrl(name: string, port = this.postgresPort): string {
    return `postgresql://agentflow:agentflow@127.0.0.1:${port}/${name}`;
  }

  redisUrl(index: number, port = this.redisPort): string {
    return `redis://127.0.0.1:${port}/${index}`;
  }

  /** Where another container reaches PostgreSQL and Redis, without the port that Docker publishes. */
  async internalUrls(databaseName: string, redisIndex: number): Promise<{ DATABASE_URL: string; REDIS_URL: string }> {
    const address = (container: string) => docker("inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", container);
    const [postgres, redis] = await Promise.all([address(this.postgres), address(this.redis)]);
    return { DATABASE_URL: `postgresql://agentflow:agentflow@${postgres}:5432/${databaseName}`, REDIS_URL: `redis://${redis}:6379/${redisIndex}` };
  }

  async remove(): Promise<void> {
    await docker("rm", "-f", "-v", ...this.processes, this.postgres, this.redis).catch(() => undefined);
  }
}

/** Forwards TCP to a service until told to behave like a dead network: open sockets, no data. */
export class Partition {
  readonly #sockets = new Set<Socket>();
  #server!: Server;
  #dropped = false;
  port = 0;

  static async to(targetPort: number): Promise<Partition> {
    const partition = new Partition();
    partition.#server = createServer((client) => {
      const upstream = connect(targetPort, "127.0.0.1");
      for (const socket of [client, upstream]) {
        partition.#sockets.add(socket);
        socket.on("error", () => undefined);
        socket.on("close", () => { partition.#sockets.delete(socket); client.destroy(); upstream.destroy(); });
        if (partition.#dropped) socket.pause();
      }
      client.on("data", (data) => upstream.write(data));
      upstream.on("data", (data) => client.write(data));
      if (partition.#dropped) for (const socket of [client, upstream]) socket.pause();
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => partition.#server.once("listening", resolve));
    partition.port = (partition.#server.address() as AddressInfo).port;
    return partition;
  }

  drop(): void {
    this.#dropped = true;
    for (const socket of this.#sockets) socket.pause();
  }

  heal(): void {
    this.#dropped = false;
    for (const socket of this.#sockets) socket.resume();
  }

  close(): void {
    for (const socket of this.#sockets) socket.destroy();
    this.#server.close();
  }
}

/** Bundles the real API and worker once, so a replacement process starts in half a second instead of three. */
export async function bundleProcesses(directory: string): Promise<{ api: string; worker: string }> {
  // The bundles look for migrations next to their own directory, as packages/db does.
  await mkdir(join(directory, "bin"), { recursive: true });
  await cp(join(repositoryRoot, "packages/db/migrations"), join(directory, "migrations"), { recursive: true });
  const bundle = async (entry: string, name: string) => {
    const outfile = join(directory, "bin", name);
    await build({
      entryPoints: [join(repositoryRoot, entry)],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      sourcemap: "linked",
      logLevel: "warning",
      external: ["pg-native", "@playwright/test"],
      banner: {
        js: [
          'import { createRequire as createBundleRequire } from "node:module";',
          'import { fileURLToPath as bundlePath } from "node:url";',
          'import { dirname as bundleDirectory } from "node:path";',
          "const require = createBundleRequire(import.meta.url);",
          "const __filename = bundlePath(import.meta.url), __dirname = bundleDirectory(__filename);",
        ].join("\n"),
      },
    });
    return outfile;
  };
  const [api, worker] = await Promise.all([
    bundle("apps/api/src/main.ts", "api.mjs"),
    bundle("packages/evaluation/src/load/worker.ts", "worker.mjs"),
  ]);
  return { api, worker };
}

export interface Tenant {
  id: string;
  token: string;
}

export interface RunningProcess {
  readonly name: string;
  readonly exited: Promise<void>;
  running(): boolean;
  kill(): Promise<void>;
}

/** One scenario's own database, Redis index, API and workers. */
export class Session {
  readonly tenants: Record<"a" | "b", Tenant> = {
    a: { id: "load-a", token: randomBytes(24).toString("hex") },
    b: { id: "load-b", token: randomBytes(24).toString("hex") },
  };
  readonly database: Database;
  readonly #children = new Set<RunningProcess>();
  #apiPort = 0;
  #api: RunningProcess | undefined;

  private constructor(
    readonly services: Services,
    private readonly binaries: { api: string; worker: string },
    readonly name: string,
    readonly redisIndex: number,
    readonly directory: string,
    private readonly environment: Record<string, string>,
    /** The Node image the API and workers run in, or undefined to run them on this machine. */
    private readonly image: string | undefined,
  ) {
    // The harness measures and seeds through this pool; the service's own limits do not apply to it.
    this.database = createDatabase(services.databaseUrl(name), { statementTimeoutMs: 0, lockTimeoutMs: 0, poolMax: 16 });
  }

  static async open(
    services: Services, binaries: { api: string; worker: string }, name: string, redisIndex: number, directory: string,
    environment: Record<string, string> = {}, image?: string,
  ): Promise<Session> {
    const databaseName = `load_${name}`;
    await docker("exec", services.postgres, "createdb", "-U", "agentflow", databaseName);
    const addresses = image ? await services.internalUrls(databaseName, redisIndex) : {};
    const session = new Session(services, binaries, databaseName, redisIndex, directory, { ...addresses, ...environment }, image);
    await migrate(session.database);
    session.#apiPort = await freePort();
    return session;
  }

  #start(name: string, file: string, environment: Record<string, string>): RunningProcess {
    const log = openSync(join(this.directory, `${this.name}-${name}.log`), "a");
    // Only what the process needs: a developer's .env or shell must not change what is measured.
    const inherited = Object.fromEntries(["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME"]
      .flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]!]])));
    const settings: Record<string, string> = {
      NODE_ENV: "test",
      DATABASE_URL: this.services.databaseUrl(this.name),
      REDIS_URL: this.services.redisUrl(this.redisIndex),
      ...this.environment,
      ...environment,
    };
    const container = this.image ? `${this.services.postgres}-${name}-${randomUUID().slice(0, 8)}` : undefined;
    if (container) this.services.processes.add(container);
    // Away from the repository: the processes read a .env near their working directory.
    const options = { cwd: dirname(file), stdio: ["ignore", log, log] as ["ignore", number, number] };
    const child: ChildProcess = container
      ? spawn("docker", [
        "run", "--rm", "--init", "--name", container, "-v", `${dirname(dirname(file))}:/app:ro`, "-w", "/app/bin",
        ...(settings.API_PORT ? ["-p", `127.0.0.1:${settings.API_PORT}:${settings.API_PORT}`, "-e", "API_HOST=0.0.0.0"] : []),
        ...Object.entries(settings).filter(([key]) => key !== "API_HOST").flatMap(([key, value]) => ["-e", `${key}=${value}`]),
        this.image!, "node", "--enable-source-maps", basename(file),
      ], options)
      : spawn(process.execPath, ["--enable-source-maps", file], {
        ...options,
        // Crash campaigns start thousands of processes, and compiling the bundle is most of a start.
        env: { ...inherited, NODE_COMPILE_CACHE: join(dirname(dirname(file)), "compile-cache"), ...settings },
      });
    closeSync(log);
    let running = true;
    const exited = new Promise<void>((resolve) => child.once("exit", () => { running = false; resolve(); }));
    const started: RunningProcess = {
      name, exited, running: () => running,
      kill: async () => {
        if (container) await docker("rm", "-f", container).catch(() => undefined);
        else child.kill("SIGKILL");
        await exited;
      },
    };
    this.#children.add(started);
    void exited.then(() => this.#children.delete(started));
    return started;
  }

  /** The API process, which also runs the outbox dispatcher and the recovery scheduler. */
  async startApi(): Promise<void> {
    this.#api = this.#start("api", this.binaries.api, {
      API_PORT: String(this.#apiPort),
      API_HOST: "127.0.0.1",
      AGENTFLOW_MAX_REQUESTS_PER_MINUTE: "1000000",
      AGENTFLOW_MAX_OPEN_RUNS: "1000000",
      AGENTFLOW_AUTH_CREDENTIALS: JSON.stringify(Object.values(this.tenants).map(({ id, token }) => ({
        id, tokenHash: createHash("sha256").update(token).digest("hex"), roles: ["operator"],
      }))),
    });
    await until(async () => (await fetch(`http://127.0.0.1:${this.#apiPort}/health`)).ok, 30_000, "API start");
  }

  async killApi(): Promise<void> {
    await this.#api?.kill();
  }

  startWorker(name: string, environment: Record<string, string> = {}): RunningProcess {
    return this.#start(name, this.binaries.worker, { WORKER_ID: name, ...environment });
  }

  async request<T>(tenant: Tenant, method: string, path: string, body?: unknown): Promise<{ status: number; body: T; ms: number }> {
    const startedAt = performance.now();
    const response = await fetch(`http://127.0.0.1:${this.#apiPort}${path}`, {
      method,
      headers: { authorization: `Bearer ${tenant.token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = await response.json() as T;
    return { status: response.status, body: answer, ms: performance.now() - startedAt };
  }

  async close(): Promise<void> {
    await Promise.all([...this.#children].map((child) => child.kill()));
    await this.database.end();
  }
}
