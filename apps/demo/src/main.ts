// pnpm demo — presenter-paced live demo of AgentFlow on an isolated, offline stack.
// pnpm demo:check — the same acts unattended; exits non-zero if any check fails (rehearsal).
import { act1, act2, act3, act4, summary, type DemoContext } from "./acts.js";
import { DemoApi } from "./api.js";
import { Narrator, bold, dim, waitFor } from "./narrate.js";
import {
  DemoUsageError, demoAdmin, demoEnvironment, demoHelp, demoToken, parseDemoArgs, runAWorkerPlans, usesRunA,
  type DemoOptions,
} from "./options.js";
import { DemoStack, PreflightError, logDir, openDatabase, preflight, prepareData } from "./stack.js";

let options: DemoOptions;
try {
  const parsed = parseDemoArgs(process.argv.slice(2), process.env);
  if (parsed === "help") { console.log(demoHelp); process.exit(0); }
  options = parsed;
} catch (error) {
  if (!(error instanceof DemoUsageError)) throw error;
  console.error(error.message);
  process.exit(2);
}

const say = new Narrator(options.auto);
const acts = [...options.acts].sort();
console.log(`\n${bold("AgentFlow · demo mode")}  ${dim(`acts ${acts.join(", ")}${options.auto ? " · unattended" : ""}${options.live ? " · live providers allowed" : " · offline (scripted provider)"}`)}`);

try {
  await preflight(options);
} catch (error) {
  if (!(error instanceof PreflightError)) throw error;
  console.error(`\n${error.message}`);
  process.exit(1);
}
say.pass("PostgreSQL, Redis and ports are ready");
await prepareData(options);
say.pass(options.keepData ? "Demo database migrated (earlier runs kept)" : "Demo database and queue reset");

const stack = new DemoStack(options, demoEnvironment(options, process.env));
const database = openDatabase(options);
const context: DemoContext = { options, stack, api: new DemoApi(stack.apiUrl), database, say, crashes: [] };
stack.onWorkerCrash = (plan, next) => {
  context.crashes.push(...plan.map((fault) => fault.id));
  say.info(`Worker died (${plan.map((fault) => `${fault.action} @ ${fault.hook} · ${fault.operationId}`).join(", ")}); supervisor started a new worker${next.length ? "" : " (no more faults)"}`);
};

let stopping = false;
async function shutdown(code: number): Promise<never> {
  if (!stopping) {
    stopping = true;
    console.log(dim("\nStopping the demo stack…"));
    say.close();
    await stack.stop().catch(() => undefined);
    await database.end().catch(() => undefined);
  }
  process.exit(code);
}
process.on("SIGINT", () => void shutdown(130));
process.on("SIGTERM", () => void shutdown(143));

try {
  await stack.startApi();
  say.pass(`API on ${stack.apiUrl} (localhost only)`);
  await stack.startWeb();
  say.pass(`Web console on ${stack.webUrl}`);
  const [first = [], ...rest] = usesRunA(options.acts) ? runAWorkerPlans(options.acts) : [[]];
  await stack.startWorker(first, rest);
  const online = await waitFor(async () => ((await context.api.workersOnline()) > 0 ? true : undefined), 45_000);
  if (!online) throw new PreflightError(`The worker did not come online; see ${logDir}`);
  say.pass("Worker online (scripted provider)");
} catch (error) {
  console.error(`\n${(error as Error).message}`);
  await shutdown(1);
}

say.act(0, "Ready", "slides 7, 10 · API, worker and dashboard as separate OS processes; PostgreSQL is the source of truth");
say.link("Dashboard", stack.webUrl);
say.info(`Sign in as ${bold(demoAdmin.username)} / ${bold(demoAdmin.password)}`);
say.info(`CLI: $env:AGENTFLOW_URL="${stack.apiUrl}"; $env:AGENTFLOW_TOKEN="${demoToken}"`);
say.info(`Process logs: ${logDir}`);
await say.enter("begin");

const steps = { 1: act1, 2: act2, 3: act3, 4: act4 } as const;
for (const act of acts) {
  try {
    await steps[act](context);
  } catch (error) {
    say.fail(`Act ${act} stopped: ${(error as Error).message}`, `Logs: ${logDir}`);
  }
}
await summary(context).catch((error: unknown) => say.fail(`Summary failed: ${(error as Error).message}`));

if (options.auto) {
  console.log(say.failures.length === 0 ? bold("\nRehearsal passed: every check held.") : bold(`\nRehearsal FAILED: ${say.failures.length} check(s).`));
  await shutdown(say.failures.length === 0 ? 0 : 1);
}
console.log(`\n${bold("The stack stays up for questions.")} ${dim("Press Ctrl+C to stop it.")}`);
