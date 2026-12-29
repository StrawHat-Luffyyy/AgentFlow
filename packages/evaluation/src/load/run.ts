// Measures AgentFlow against the service targets in ARCHITECTURE.md section 8, on containers and
// processes of its own: pnpm eval:load [--only api,idle] [--crashes 10000] [--help]
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scenarios, type LoadOptions, type Measurement, type ScenarioName } from "./scenarios.js";
import { bundleProcesses, docker, Services, Session } from "./stack.js";

const names = Object.keys(scenarios) as ScenarioName[];
/** The others kill, hold or cut off processes in ways that need them on this machine. */
const containedScenarios: ScenarioName[] = ["api", "idle", "throughput", "fairness"];
const { values } = parseArgs({
  options: {
    only: { type: "string" },
    output: { type: "string" },
    "tenant-runs": { type: "string", default: "1000000" },
    crashes: { type: "string", default: "200" },
    "crash-workers": { type: "string", default: "6" },
    "throughput-seconds": { type: "string", default: "60" },
    "backlog-runs": { type: "string", default: "10000" },
    "node-image": { type: "string" },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  console.log(`pnpm eval:load [options]
  --only <names>              comma-separated: ${names.join(", ")} (default: all)
  --output <dir>              default: evaluation-results/load-<time>
  --tenant-runs <n>           runs in the tenant for the API latencies (default 1000000)
  --crashes <n>               process kills in the crash campaign (default 200; the target names 10000)
  --crash-workers <n>         workers alive at once in that campaign (default 6)
  --throughput-seconds <n>    default 60
  --backlog-runs <n>          the other tenant's backlog (default 10000)
  --node-image <image>        run the API and workers in containers of this Node image, beside
                              PostgreSQL and Redis (only: ${containedScenarios.join(", ")}).
Needs Docker. It starts and removes its own PostgreSQL and Redis containers.`);
  process.exit(0);
}

function positive(name: Exclude<keyof typeof values, "help" | "only" | "output" | "node-image">): number {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a positive integer`);
  return value;
}
const options: LoadOptions = {
  tenantRuns: positive("tenant-runs"),
  crashes: positive("crashes"),
  crashWorkers: positive("crash-workers"),
  throughputSeconds: positive("throughput-seconds"),
  backlogRuns: positive("backlog-runs"),
};
const selected = values.only ? values.only.split(",").map((name) => name.trim() as ScenarioName) : names;
for (const name of selected) if (!names.includes(name)) throw new Error(`Unknown scenario: ${name}`);
const image = values["node-image"];
if (image) {
  const local = selected.filter((name) => !containedScenarios.includes(name));
  if (local.length > 0) throw new Error(`These scenarios need their processes on this machine, so they cannot take --node-image: ${local.join(", ")}`);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const directory = resolve(values.output ?? join("evaluation-results", `load-${new Date().toISOString().slice(0, 19).replaceAll(":", "")}`));
await mkdir(directory, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), "agentflow-load-"));
const startedAt = new Date();
const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${message}`);

let services: Services | undefined;
const measurements: Measurement[] = [];
const raw: Record<string, unknown> = {};
const failures: Record<string, string> = {};

async function writeReport(): Promise<void> {
  const environment = {
    commit: git("rev-parse", "HEAD"),
    uncommittedChanges: git("status", "--porcelain", "--", "apps", "packages").length > 0,
    cpu: cpus()[0]?.model.trim(), logicalCpus: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()}`,
    node: image ? await docker("run", "--rm", image, "node", "--version") : process.version,
    postgres: services ? (await docker("exec", services.postgres, "postgres", "--version")) : null,
    redis: services ? (await docker("exec", services.redis, "redis-server", "--version")).split(" ").slice(0, 3).join(" ") : null,
    setup: "One API process (with the outbox dispatcher and the recovery scheduler) and two workers at concurrency 16 with 20 database connections each. " +
      "Other settings are the defaults, except in the outage, partition and crash scenarios, which use leases of 1 to 2 s and faster recovery polls. " +
      (image
        ? `They run in containers of ${image} beside PostgreSQL and Redis. The client runs on this machine. Everything shares it.`
        : "They run on this machine and reach PostgreSQL and Redis through ports that Docker publishes. Everything shares the machine."),
  };
  await writeFile(join(directory, "report.json"), `${JSON.stringify({
    kind: "load-measurement", startedAt, finishedAt: new Date(), environment, options, scenarios: selected, measurements, failures, raw,
  }, null, 2)}\n`);
  const row = (measurement: Measurement) =>
    `| ${measurement.target} | ${measurement.measured}${measurement.note ? `. ${measurement.note}` : ""} | ${measurement.met ? "Met" : "**Missed**"} |`;
  await writeFile(join(directory, "report.md"), [
    "# Load and fault measurements", "",
    `Measured on ${startedAt.toISOString().slice(0, 10)} at commit \`${environment.commit.slice(0, 7)}\`${environment.uncommittedChanges ? " plus uncommitted changes" : ""}, by \`pnpm eval:load\`. Raw results: \`report.json\`.`, "",
    `Machine: ${environment.cpu}, ${environment.logicalCpus} logical CPUs, ${environment.memoryGb} GB, ${environment.os}, Node ${environment.node}, ${environment.postgres ?? "PostgreSQL"}, ${environment.redis ?? "Redis"}.`, "",
    `Setup: ${environment.setup}`, "",
    "| Target | Measured | Result |", "|---|---|---|", ...measurements.map(row),
    ...Object.entries(failures).map(([name, message]) => `| Scenario \`${name}\` | Did not finish: ${message.split("\n")[0]} | **Missed** |`), "",
  ].join("\n"));
}

let interrupted = false;
process.once("SIGINT", () => { interrupted = true; void services?.remove().finally(() => process.exit(130)); });
try {
  log("starting PostgreSQL and Redis, bundling the API and the worker");
  const [binaries, started] = await Promise.all([bundleProcesses(temporary), Services.start()]);
  services = started;
  let redisIndex = 0;
  for (const name of selected) {
    log(`scenario ${name}`);
    const before = Date.now();
    try {
      const result = await scenarios[name]({
        services, options, log,
        open: (session, environment) => Session.open(started, binaries, session, redisIndex++, directory, environment, image),
      });
      measurements.push(...result.measurements);
      raw[name] = result.raw;
      for (const { met, id, measured } of result.measurements) log(`  ${met ? "met   " : "MISSED"}  ${id}: ${measured}`);
    } catch (error) {
      if (interrupted) break;
      failures[name] = error instanceof Error ? error.message : String(error);
      console.error(error);
    }
    log(`scenario ${name} took ${Math.round((Date.now() - before) / 1_000)} s`);
    await writeReport();
  }
} finally {
  await services?.remove();
  await rm(temporary, { recursive: true, force: true });
}
log(`report: ${join(directory, "report.md")}`);
if (Object.keys(failures).length > 0) process.exitCode = 1;
