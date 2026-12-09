// The four acts. Each one narrates, waits for the presenter, injects its faults, then checks the
// outcome against the API / database and says exactly where to point in the dashboard.
// A failed check prints ✗ with a hint and the act carries on, so one hiccup never ends the demo.
import type { Database } from "@agentflow/db";
import type { DemoApi, DemoApproval, DemoRun } from "./api.js";
import { bold, waitFor, type Narrator } from "./narrate.js";
import { crashAfterLlmResponse, crashAfterReceiverCommit, demoToken, failureClassFaults, type DemoOptions } from "./options.js";
import type { DemoStack } from "./stack.js";

export interface DemoContext {
  options: DemoOptions;
  stack: DemoStack;
  api: DemoApi;
  database: Database;
  say: Narrator;
  /** Fault ids of injected crashes so far, in order. */
  crashes: string[];
  runA?: string;
  runB?: string;
}

const short = (id: string) => id.slice(0, 8);
const runLink = (context: DemoContext, id: string) => `${context.stack.webUrl}/runs/${id}`;

const terminal = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT", "BUDGET_EXCEEDED"]);

/** Waits for `status`; gives up at once (saying why) if the run ends in another terminal status. */
async function statusIs(context: DemoContext, id: string, status: string, timeoutMs: number): Promise<DemoRun | undefined> {
  let ended: DemoRun | undefined;
  const run = await waitFor(async () => {
    const current = await context.api.getRun(id);
    if (current.publicStatus === status) return current;
    if (terminal.has(current.publicStatus)) { ended = current; return current; }
    return undefined;
  }, timeoutMs);
  if (ended) {
    const reason = (ended.failure as { message?: string } | null)?.message;
    context.say.fail(`Run ${short(id)} ended ${ended.publicStatus}${reason ? `: ${reason}` : ""}`, `Open ${runLink(context, id)}`);
    return undefined;
  }
  return run;
}

async function pendingApproval(context: DemoContext, id: string): Promise<DemoApproval | undefined> {
  return (await context.api.approvals(id)).find((approval) => approval.status === "PENDING");
}

async function ensureRunA(context: DemoContext): Promise<string> {
  if (!context.runA) {
    context.runA = await context.api.startReferenceRun("crash-recovery");
    context.say.link("Run A", runLink(context, context.runA));
  }
  return context.runA;
}

async function crashed(context: DemoContext, faultId: string, timeoutMs: number): Promise<boolean> {
  return (await waitFor(async () => (context.crashes.includes(faultId) ? true : undefined), timeoutMs)) === true;
}

/** Approve from the dashboard (or the CLI); Enter, or --auto, approves from here instead. */
async function approveRun(context: DemoContext, id: string, prompt: string): Promise<void> {
  const approval = await waitFor(() => pendingApproval(context, id), 60_000);
  if (!approval) { context.say.fail("No pending approval to decide"); return; }
  const how = await context.say.untilOrEnter(prompt,
    async () => (await context.api.approvals(id)).some((item) => item.id === approval.id && item.status !== "PENDING"),
    () => context.api.approve(approval));
  context.say.pass(how === "enter" ? "Approved by the demo's reviewer token" : "Approval decided by the reviewer");
}

/* ------------------------------------------------------------------- Act 1 */
export async function act1(context: DemoContext): Promise<void> {
  const { say } = context;
  say.act(1, "Crash after the LLM answered", "slides 10, 18 · durable state · leases · fencing · LLM journal");
  say.say(
    "We start the nine-step cloud-comparison run (scripted provider, fully offline).",
    "Right after analyze-features gets its LLM answer and AgentFlow journals it, the worker is SIGKILLed.",
    "A supervisor starts a new worker; the lease expires and the step is reclaimed at a new fencing epoch.",
  );
  await say.enter("start Run A");
  const id = await ensureRunA(context);
  if (!say.check(await crashed(context, crashAfterLlmResponse.id, 90_000),
    "Worker killed after the LLM response was journalled; replacement worker started",
    `Check ${context.stack.webUrl} and test-results/demo/worker-*.log`)) return;

  const replayed = await waitFor(async () =>
    (await context.api.history(id)).some((event) => event.type === "LLM_JOURNAL_REPLAYED") ? true : undefined, 45_000);
  say.check(replayed === true, "analyze-features reused the journalled LLM response instead of calling the model again");

  const run = await context.api.getRun(id);
  const index = run.steps.findIndex((step) => step.nodeKey === "analyze-features");
  const before = run.steps.slice(0, Math.max(0, index));
  say.check(before.length === 5 && before.every((step) => step.attemptCount === 1),
    `The ${before.length} committed steps before it were not re-executed (attempt 1 each)`);
  const epoch = run.steps[index]?.leaseEpoch ?? 0;
  say.check(epoch >= 2, `analyze-features now runs at fencing epoch ${epoch}; the dead worker's epoch is rejected`);
  const usage = await context.api.usage(id);
  const saved = usage.savedByReplayInputTokens + usage.savedByReplayOutputTokens;
  say.check(saved > 0, `${saved.toLocaleString("en-US")} tokens not re-billed (${usage.replayedCalls} LLM call replayed)`);

  say.say(
    `Point at: Recovery events → ${bold("Replayed from journal")}, ${bold("Lease expired")}`,
    "Point at: analyze-features in the inspector → epoch 2, attempt 2/3",
    `Point at: Tokens card → ${bold("Saved by journal replay")}; Runs list → ${bold("Saved")} column`,
  );
}

/* ------------------------------------------------------------------- Act 2 */
export async function act2(context: DemoContext): Promise<void> {
  const { say, stack } = context;
  say.act(2, "Kill everything while a human decides", "slides 11, 18 · approvals survive restarts · role-gated");
  const id = await ensureRunA(context);
  const waiting = await statusIs(context, id, "WAITING_APPROVAL", 120_000);
  if (!say.check(waiting !== undefined, "Run A is parked at approve-publication, holding no worker")) return;
  const before = await pendingApproval(context, id);
  if (!before) { say.fail("No pending approval found"); return; }
  say.info(`Pending approval ${short(before.id)} · payload hash ${before.payloadHash.slice(0, 16)}…`);
  say.say(
    "The approval, its proposal and payload hashes live in PostgreSQL — not in any process.",
    "Now we kill both the API and the worker.",
  );
  await say.enter("kill the API and the worker");
  await stack.killWorker();
  await stack.stopApi();
  say.pass("API and worker killed (SIGKILL)");
  say.say("Point at: the dashboard's live indicator — the API is gone.");
  await say.enter("start them again");
  await stack.startApi();
  await stack.restartWorker();
  const after = await waitFor(async () => (await context.api.approvals(id)).find((approval) => approval.id === before.id), 30_000);
  say.check(after?.status === "PENDING" && after.payloadHash === before.payloadHash,
    `Same approval after the restart, same payload hash ${before.payloadHash.slice(0, 16)}…`);
  say.say(`Point at: ${bold("Approvals")} page — only the research-reviewer role may decide.`);
}

/* ------------------------------------------------------------------- Act 3 */
export async function act3(context: DemoContext): Promise<void> {
  const { say } = context;
  say.act(3, "Crash after the side effect", "slides 11, 18 · F7 idempotency keys · exactly one effect");
  const id = await ensureRunA(context);
  if (!(await statusIs(context, id, "WAITING_APPROVAL", 120_000))) { say.fail("Run A is not waiting for approval"); return; }
  say.say(
    "After approval, publish-report writes to the receiver with a deterministic idempotency key.",
    "The receiver commits — then the worker is killed before AgentFlow records its own checkpoint.",
    "The retry presents the same key; the receiver returns its stored receipt instead of publishing twice.",
  );
  const crashPlanned = context.stack.workerPlan.some((fault) => fault.id === crashAfterReceiverCommit.id);
  await approveRun(context, id, "Approve the publication in the dashboard (Approvals page)");
  if (crashPlanned) {
    say.check(await crashed(context, crashAfterReceiverCommit.id, 60_000), "Worker killed after the receiver committed; replacement worker started");
  }
  const done = await statusIs(context, id, "SUCCEEDED", 90_000);
  if (!done) { say.fail("Run A did not reach SUCCEEDED"); return; }
  say.pass("Run A SUCCEEDED");
  const effects = await context.database.query<{ count: string }>(
    // Receiver-side truth: effects whose idempotency key belongs to this run's idempotency records.
    `SELECT count(*)::text AS count FROM controlled_publication_effects e
     WHERE e.idempotency_key IN (SELECT r.idempotency_key FROM idempotency_records r WHERE r.run_id = $1)`, [id]);
  const count = Number(effects.rows[0]?.count ?? 0);
  say.check(count === 1, `Receiver ledger: exactly ${count} publication effect for this run`);
  const output = done.steps.find((step) => step.nodeKey === "publish-report")?.acceptedOutput as { receiverReplayed?: boolean } | undefined;
  if (crashPlanned) say.check(output?.receiverReplayed === true, "The retry got the stored receipt back (receiverReplayed = true)");
  say.say(
    `Point at: publish-report → Output → ${bold("Effect receipt")} (ACCEPTED, Replayed: yes)`,
    `Point at: ${bold("Result")} panel → the rendered report → ${bold("Download PDF")}`,
  );
}

/* ------------------------------------------------------------------- Act 4 */
export async function act4(context: DemoContext): Promise<void> {
  const { say, stack } = context;
  say.act(4, "Failures, classified and retried", "slides 11, 21 · TIMEOUT · TRANSIENT backoff · CLI");
  say.say(
    "Run B gets an injected read timeout on search-azure and two HTTP 503s on analyze-pricing.",
    "Each failure is classified; TIMEOUT and TRANSIENT retry with exponential backoff + jitter.",
    "Then we drive the approval from the terminal client instead of the browser.",
  );
  await say.enter("start Run B");
  await stack.startWorker(failureClassFaults);
  const id = await context.api.startReferenceRun("failure-classes");
  context.runB = id;
  say.link("Run B", runLink(context, id));

  const priced = await waitFor(async () => {
    const run = await context.api.getRun(id);
    return run.steps.find((step) => step.nodeKey === "analyze-pricing")?.status === "SUCCEEDED" ? run : undefined;
  }, 120_000);
  if (!priced) { say.fail("analyze-pricing did not succeed"); return; }
  say.pass("analyze-pricing succeeded after its retries");
  const attempts = await context.api.attempts(id);
  const classes = (nodeKey: string) => {
    const stepId = priced.steps.find((step) => step.nodeKey === nodeKey)?.id;
    return attempts.filter((attempt) => attempt.stepId === stepId).sort((a, b) => a.attemptNo - b.attemptNo);
  };
  const azure = classes("search-azure");
  say.check(azure[0]?.errorClass === "TIMEOUT" && azure.at(-1)?.status === "SUCCEEDED",
    `search-azure: ${azure.map((attempt) => attempt.errorClass ?? attempt.status).join(" → ")}`);
  const pricing = classes("analyze-pricing");
  say.check(pricing.filter((attempt) => attempt.errorClass === "TRANSIENT").length === 2 && pricing.at(-1)?.status === "SUCCEEDED",
    `analyze-pricing: ${pricing.map((attempt) => attempt.errorClass ?? attempt.status).join(" → ")}`);
  say.say("Point at: analyze-pricing → Attempts tab (Transient, Transient, Succeeded) and History.");

  if (!(await statusIs(context, id, "WAITING_APPROVAL", 120_000))) { say.fail("Run B did not reach its approval"); return; }
  const cliEnv = `$env:AGENTFLOW_URL="${stack.apiUrl}"; $env:AGENTFLOW_TOKEN="${demoToken}"`;
  say.say("In a second terminal (PowerShell):");
  for (const line of [
    cliEnv,
    `pnpm agentflow runs watch ${short(id)}            # exits 12: waiting for approval`,
    `pnpm agentflow approvals list --run ${short(id)}`,
    "pnpm agentflow approvals approve <approval-id>    # re-checks the SHA-256 hashes before signing",
    `pnpm agentflow runs show ${short(id)} --json`,
  ]) console.log(`      ${line}`);
  await approveRun(context, id, "Approve Run B with the CLI");
  say.check((await statusIs(context, id, "SUCCEEDED", 90_000)) !== undefined, "Run B SUCCEEDED");
}

/** Closing numbers for the runs this demo started. */
export async function summary(context: DemoContext): Promise<void> {
  const { say } = context;
  say.act("✓", "Summary", "what the database says, not the slides");
  for (const [label, id] of [["Run A", context.runA], ["Run B", context.runB]] as const) {
    if (!id) continue;
    const run = await context.api.getRun(id);
    const usage = await context.api.usage(id);
    const saved = usage.savedByReplayInputTokens + usage.savedByReplayOutputTokens + usage.savedByCacheInputTokens + usage.savedByCacheOutputTokens;
    const reexecuted = run.steps.filter((step) => step.status === "SUCCEEDED" && step.attemptCount > 1).map((step) => step.nodeKey);
    say.info(`${label} ${short(id)}: ${bold(run.publicStatus)} · ${usage.billedCalls} billed LLM calls · ${usage.replayedCalls} replayed · ${saved.toLocaleString("en-US")} tokens saved`);
    say.info(`   steps that needed a retry: ${reexecuted.join(", ") || "none"} (each committed once)`);
  }
}
