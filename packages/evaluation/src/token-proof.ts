/**
 * Token proof: what a campaign's provider-reported usage shows about one claim.
 *
 *   AgentFlow does not make an individual LLM call cheaper. It eliminates tokens spent
 *   re-executing work that already completed (crash restarts, retries after a call already
 *   succeeded, duplicate triggers) and context bloat from a growing transcript.
 *
 * Every figure is computed from `evidence.jsonl` (the provider-result events with the
 * provider's own usage payload), never from AgentFlow's self-reported savings or from
 * estimates. Fault cells are reported as deterministic counts with min/max; only E0's
 * per-call parity carries a bootstrap interval.
 *
 *   node --import tsx packages/evaluation/src/token-proof.ts <dir>           write token-proof.md/.json
 *   node --import tsx packages/evaluation/src/token-proof.ts --verify <dir>  re-derive and check everything
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeGeminiUsage, normalizeGroqUsage } from "@agentflow/harness";
import { canonicalJson } from "@agentflow/shared";
import { hasReportedUsage } from "./real-metrics.js";
import { bootstrapMeanInterval, type ConfidenceInterval } from "./statistics.js";

export const proofClaim = "AgentFlow does not make an individual LLM call cheaper; it eliminates tokens spent re-executing work that already completed.";
/** Failure probabilities for the expected-savings sensitivity table. Inputs, never measured. */
export const failureProbabilities = [0.01, 0.05, 0.1] as const;

export interface ProofEvent { sequence?: string; event: string; operation: string | null; detail: Record<string, any> }
export interface ProofTrial {
  trialId: string; system: string; scenario: string; pair: string; outcome: string;
  exclusionReason: string | null; outcomeEquivalent: boolean | null; outcomeReasons: string[];
  duplicateTrigger: { mode: string; responses: Array<{ status: number | null; runId: string | null; error: string | null }>; runRows: number | null } | null;
  events: ProofEvent[];
}

export interface Range { mean: number; min: number; max: number; n: number }
const range = (values: readonly number[]): Range => values.length === 0
  ? { mean: 0, min: 0, max: 0, n: 0 }
  : { mean: Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 10) / 10, min: Math.min(...values), max: Math.max(...values), n: values.length };

/** A provider call as the provider reported it. */
export interface ProviderCall { operation: string; turn: number; inputTokens: number; outputTokens: number; reported: boolean }

export function providerCalls(events: readonly ProofEvent[]): ProviderCall[] {
  return events.filter((e) => e.event === "provider-result").map((e) => ({
    operation: e.operation ?? "", turn: Number(e.detail.turn ?? 1),
    inputTokens: Number(e.detail.usage?.inputTokens ?? 0), outputTokens: Number(e.detail.usage?.outputTokens ?? 0),
    reported: hasReportedUsage(e),
  }));
}

/**
 * Billed = every provider result. Wasted = results for a step+turn that already had a
 * result earlier in the same trial (across restarts, retries and duplicate invocations):
 * work that had completed and was paid for again.
 */
export function trialTokens(events: readonly ProofEvent[]): { billed: number; wasted: number; calls: number; repeatedCalls: number; first: Map<string, ProviderCall> } {
  const first = new Map<string, ProviderCall>();
  let billed = 0; let wasted = 0; let repeatedCalls = 0;
  for (const call of providerCalls(events)) {
    const tokens = call.inputTokens + call.outputTokens;
    billed += tokens;
    const key = `${call.operation}#${call.turn}`;
    if (first.has(key)) { wasted += tokens; repeatedCalls++; } else first.set(key, call);
  }
  return { billed, wasted, calls: first.size + repeatedCalls, repeatedCalls, first };
}

export interface ProofManifest {
  campaign: string; provider: string; model: string; context?: string; sourceRevision?: string; sourceDiffHash?: string;
  proof?: { smoke: boolean; notProof: boolean; requireReportedUsage: boolean; tpmLimit: number | null; naiveScriptSha256: string };
  evidenceSha256?: string; resultsSha256?: string; seed?: number;
}

export interface CellResult {
  scenario: string; system: string; trials: number; succeeded: number; outcomeEquivalent: number;
  billed: Range; wasted: Range; repeatedCalls: number;
  vsA1: { wastedDifference: number; verdict: "fewer" | "tie" | "more" | "not comparable" | "is A1" } | null;
}

export interface ProofResult {
  claim: string; campaign: string; provider: string; model: string; notProof: boolean;
  validity: { trials: number; validTrials: number; providerCalls: number; reportedCalls: number; withProviderRequestId: number;
    exclusions: Array<{ trialId: string; system: string; scenario: string; reason: string }> };
  negativeControl: {
    perSystem: Array<{ system: string; trials: number; billed: Range; wasted: Range }>;
    parity: Array<{ operation: string; a1Input: Range; n0Input: Range; inputIdentical: boolean;
      outputDifference: (ConfidenceInterval & { pairs: number }) | null }>;
    contextBloat: Array<{ operation: string; n0Input: Range; historyInput: Range; extraInputPerCall: Range }>;
  };
  cells: CellResult[];
  duplicateRace: Array<{ trialId: string; system: string; runRows: number | null; statuses: Array<number | null>; raceSafe: boolean }>;
  expectedSavings: Array<{ scenario: string; baseline: string; wastedPerFailureBaseline: number; wastedPerFailureA1: number;
    savedPerFailure: number; perRunAt: Record<string, number> }>;
}

const scenarioCategory: Record<string, string> = {
  E1: "crash before a step: restart", E2B: "crash after a completed LLM call", E9: "retry after a completed LLM call",
  D1: "duplicate trigger (sequential)", "D1-concurrent": "duplicate trigger (concurrent)",
};

export function computeProof(manifest: ProofManifest, trials: readonly ProofTrial[], seed = 42): ProofResult {
  const valid = trials.filter((t) => !t.exclusionReason);
  const allCalls = trials.flatMap((t) => t.events.filter((e) => e.event === "provider-result"));
  const bySystem = (scenario: string) => {
    const map = new Map<string, ProofTrial[]>();
    for (const t of valid.filter((t) => t.scenario === scenario)) map.set(t.system, [...(map.get(t.system) ?? []), t]);
    return map;
  };

  // E0 negative control: nothing fails, so nothing should be wasted by anyone.
  const e0 = bySystem("E0");
  const perSystem = [...e0].map(([system, group]) => ({ system, trials: group.length,
    billed: range(group.map((t) => trialTokens(t.events).billed)), wasted: range(group.map((t) => trialTokens(t.events).wasted)) }));
  const firstCalls = (group: readonly ProofTrial[] | undefined, operation: string) =>
    (group ?? []).map((t) => trialTokens(t.events).first.get(`${operation}#1`)).filter((c): c is ProviderCall => Boolean(c));
  const operations = ["analyze-pricing", "analyze-features"];
  const parity = e0.has("A1") && e0.has("N0") ? operations.map((operation) => {
    const a1 = firstCalls(e0.get("A1"), operation); const n0 = firstCalls(e0.get("N0"), operation);
    const a1ByPair = new Map(e0.get("A1")!.map((t) => [t.pair, trialTokens(t.events).first.get(`${operation}#1`)]));
    const pairs = e0.get("N0")!.flatMap((t) => {
      const mine = trialTokens(t.events).first.get(`${operation}#1`); const theirs = a1ByPair.get(t.pair);
      return mine && theirs ? [mine.outputTokens - theirs.outputTokens] : [];
    });
    const ci = bootstrapMeanInterval(pairs, seed);
    return { operation, a1Input: range(a1.map((c) => c.inputTokens)), n0Input: range(n0.map((c) => c.inputTokens)),
      inputIdentical: a1.length > 0 && n0.length > 0 && new Set([...a1, ...n0].map((c) => c.inputTokens)).size === 1,
      outputDifference: ci ? { ...ci, pairs: pairs.length } : null };
  }) : [];
  const contextBloat = e0.has("N0") && e0.has("N0-history") ? operations.map((operation) => {
    const n0 = firstCalls(e0.get("N0"), operation).map((c) => c.inputTokens);
    const history = firstCalls(e0.get("N0-history"), operation).map((c) => c.inputTokens);
    const baseline = range(n0).mean;
    return { operation, n0Input: range(n0), historyInput: range(history), extraInputPerCall: range(history.map((h) => h - baseline)) };
  }) : [];

  // Fault cells: deterministic counts, min/max; A1 compared with each baseline, ties included.
  const cells: CellResult[] = [];
  const faultScenarios = [...new Set(trials.map((t) => t.scenario))].filter((s) => s !== "E0");
  for (const scenario of faultScenarios) {
    const groups = bySystem(scenario);
    const a1 = groups.get("A1");
    const equivalentAll = (group: readonly ProofTrial[]) => group.every((t) => t.outcome !== "SUCCEEDED" || t.outcomeEquivalent !== false);
    const a1Wasted = a1 ? range(a1.map((t) => trialTokens(t.events).wasted)) : null;
    for (const [system, group] of groups) {
      const wasted = range(group.map((t) => trialTokens(t.events).wasted));
      let vsA1: CellResult["vsA1"] = null;
      if (system === "A1") vsA1 = { wastedDifference: 0, verdict: "is A1" };
      else if (a1 && a1Wasted) {
        const comparable = equivalentAll(group) && equivalentAll(a1);
        const difference = Math.round((wasted.mean - a1Wasted.mean) * 10) / 10;
        vsA1 = { wastedDifference: difference,
          verdict: !comparable ? "not comparable" : difference === 0 ? "tie" : difference > 0 ? "fewer" : "more" };
      }
      cells.push({ scenario, system, trials: group.length, succeeded: group.filter((t) => t.outcome === "SUCCEEDED").length,
        outcomeEquivalent: group.filter((t) => t.outcomeEquivalent === true).length,
        billed: range(group.map((t) => trialTokens(t.events).billed)), wasted,
        repeatedCalls: group.reduce((sum, t) => sum + trialTokens(t.events).repeatedCalls, 0), vsA1 });
    }
  }

  // AgentFlow under two simultaneous submissions: one run row, and nothing executed twice.
  const duplicateRace = valid.filter((t) => t.scenario === "D1-concurrent" && t.system === "A1").map((t) => ({
    trialId: t.trialId, system: t.system, runRows: t.duplicateTrigger?.runRows ?? null,
    statuses: (t.duplicateTrigger?.responses ?? []).map((r) => r.status),
    raceSafe: t.duplicateTrigger?.runRows === 1 && trialTokens(t.events).repeatedCalls === 0,
  }));

  // Savings = P(failure) x work that had completed before it (the waste that failure causes).
  const expectedSavings = cells.filter((c) => c.vsA1 && c.vsA1.verdict !== "is A1" && c.vsA1.verdict !== "not comparable").map((c) => {
    const a1 = cells.find((x) => x.scenario === c.scenario && x.system === "A1")!;
    const savedPerFailure = Math.round((c.wasted.mean - a1.wasted.mean) * 10) / 10;
    return { scenario: c.scenario, baseline: c.system, wastedPerFailureBaseline: c.wasted.mean, wastedPerFailureA1: a1.wasted.mean,
      savedPerFailure, perRunAt: Object.fromEntries(failureProbabilities.map((p) => [String(p), Math.round(p * savedPerFailure * 10) / 10])) };
  });

  return {
    claim: proofClaim, campaign: manifest.campaign, provider: manifest.provider, model: manifest.model,
    notProof: manifest.proof?.notProof ?? manifest.provider === "scripted",
    validity: { trials: trials.length, validTrials: valid.length, providerCalls: allCalls.length,
      reportedCalls: allCalls.filter(hasReportedUsage).length,
      withProviderRequestId: allCalls.filter((e) => typeof e.detail.providerRequestId === "string" && e.detail.providerRequestId).length,
      exclusions: trials.filter((t) => t.exclusionReason).map((t) => ({ trialId: t.trialId, system: t.system, scenario: t.scenario, reason: t.exclusionReason! })) },
    negativeControl: { perSystem, parity, contextBloat },
    cells, duplicateRace, expectedSavings,
  };
}

export function renderProof(result: ProofResult, manifest: ProofManifest): string {
  const r = (x: Range) => x.n === 0 ? "–" : x.min === x.max ? `${x.mean}` : `${x.mean} (min ${x.min}, max ${x.max})`;
  const lines: string[] = [];
  lines.push(`# Token proof: ${result.campaign}`, "");
  if (result.notProof) lines.push("> **NOT PROOF.** Smoke rehearsal on the scripted provider: token counts are estimates, not provider-reported usage.", "");
  lines.push(`**Claim tested:** ${result.claim}`, "",
    result.notProof
      ? `- Provider: ${result.provider}, model ${result.model}; figures are computed from the scripted provider's estimated usage in \`evidence.jsonl\`.`
      : `- Provider: ${result.provider}, model ${result.model}; every figure is computed from provider-reported usage in \`evidence.jsonl\`.`,
    `- Provider calls: ${result.validity.providerCalls}; with provider-reported usage: ${result.validity.reportedCalls}; with a provider request id: ${result.validity.withProviderRequestId}.`,
    `- Trials: ${result.validity.trials}; valid: ${result.validity.validTrials}; excluded (INVALID_USAGE, rerun): ${result.validity.exclusions.length}.`,
    `- Evidence SHA-256: \`${manifest.evidenceSha256 ?? "n/a"}\`; source revision \`${manifest.sourceRevision ?? "unknown"}\` (diff hash \`${manifest.sourceDiffHash ?? "n/a"}\`).`,
    `- Reproduce every number offline: \`pnpm eval:token-proof:verify <this directory>\`.`, "");

  lines.push("## 1. Negative control (E0: nothing fails)", "",
    "If AgentFlow made calls cheaper, it would show here. With no failure there is no completed work to redo, so every system should waste 0.", "",
    "| System | Trials | Billed tokens / run | Wasted tokens / run |", "|---|---|---|---|",
    ...result.negativeControl.perSystem.map((s) => `| ${s.system} | ${s.trials} | ${r(s.billed)} | ${r(s.wasted)} |`), "");
  if (result.negativeControl.parity.length) {
    lines.push("**Per-call parity, AgentFlow (A1) vs naive script with the same prompts (N0):**", "",
      "| Call | A1 input tokens | N0 input tokens | Identical input | N0 − A1 output tokens (mean, 95% CI) |", "|---|---|---|---|---|",
      ...result.negativeControl.parity.map((p) => `| ${p.operation} | ${r(p.a1Input)} | ${r(p.n0Input)} | ${p.inputIdentical ? "yes" : "no"} | ${p.outputDifference
        ? `${p.outputDifference.estimate.toFixed(1)} (${p.outputDifference.lower.toFixed(1)} to ${p.outputDifference.upper.toFixed(1)}), ${p.outputDifference.pairs} pairs` : "–"} |`),
      "", "Output length varies run to run even at temperature 0, so output parity is an interval; an interval containing 0 means no per-call difference was measured.", "");
  }
  if (result.negativeControl.contextBloat.length) {
    lines.push("**Context bloat, naive transcript (N0-history) vs fresh prompt per step (N0):**", "",
      "| Call | N0 input tokens | N0-history input tokens | Extra input per call |", "|---|---|---|---|",
      ...result.negativeControl.contextBloat.map((c) => `| ${c.operation} | ${r(c.n0Input)} | ${r(c.historyInput)} | ${r(c.extraInputPerCall)} |`), "");
  }

  lines.push("## 2. Waste per failure (deterministic counts, min/max)", "",
    "Wasted tokens = provider-reported tokens for a step that had already completed in the same run and was paid for again.", "");
  for (const scenario of [...new Set(result.cells.map((c) => c.scenario))]) {
    lines.push(`### ${scenario}: ${scenarioCategory[scenario] ?? scenario}`, "",
      "| System | Trials | Succeeded | Outcome-equivalent | Billed / run | Wasted / run | Repeated calls | vs A1 |", "|---|---|---|---|---|---|---|---|",
      ...result.cells.filter((c) => c.scenario === scenario).map((c) => `| ${c.system} | ${c.trials} | ${c.succeeded} | ${c.outcomeEquivalent} | ${r(c.billed)} | ${r(c.wasted)} | ${c.repeatedCalls} | ${
        !c.vsA1 ? "–" : c.vsA1.verdict === "is A1" ? "–" : c.vsA1.verdict === "not comparable" ? "not comparable (outcome check)"
          : c.vsA1.verdict === "tie" ? "tie" : `A1 wastes ${Math.abs(c.vsA1.wastedDifference)} ${c.vsA1.verdict === "fewer" ? "fewer" : "more"}`} |`), "");
  }
  if (result.duplicateRace.length) {
    lines.push("### AgentFlow under two simultaneous submissions (D1-concurrent)", "",
      "| Trial | Responses (HTTP) | Runs for the creation key | Race-safe |", "|---|---|---|---|",
      ...result.duplicateRace.map((d) => `| ${d.trialId} | ${d.statuses.join(", ")} | ${d.runRows ?? "–"} | ${d.raceSafe ? "yes" : "NO"} |`),
      "", "The creation key is unique in the database; the losing request gets HTTP 409 (or the same run) and nothing executes twice.", "");
  }

  lines.push("## 3. Expected savings per run", "",
    "Expected tokens saved per run = P(failure) × work completed before that failure. The waste per failure is measured above; P(failure) is an input, not a measurement, shown at three illustrative rates.", "",
    `| Scenario | Baseline | Baseline wastes / failure | A1 wastes / failure | Saved / failure | ${failureProbabilities.map((p) => `Saved / run at ${p * 100}%`).join(" | ")} |`,
    `|---|---|---|---|---|${failureProbabilities.map(() => "---").join("|")}|`,
    ...result.expectedSavings.map((s) => `| ${s.scenario} | ${s.baseline} | ${s.wastedPerFailureBaseline} | ${s.wastedPerFailureA1} | ${s.savedPerFailure} | ${failureProbabilities.map((p) => s.perRunAt[String(p)]).join(" | ")} |`), "");

  lines.push("## 4. Not a token-waste category", "",
    "Rate limits (HTTP 429) are not billed by Groq or Gemini, so retrying them costs every system 0 tokens. They are excluded from savings.", "");
  if (result.validity.exclusions.length) {
    lines.push("## 5. Exclusions (rerun until n valid trials per cell)", "", "| Trial | System | Scenario | Reason |", "|---|---|---|---|",
      ...result.validity.exclusions.map((e) => `| ${e.trialId} | ${e.system} | ${e.scenario} | ${e.reason} |`), "");
  }
  return lines.join("\n");
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

interface ResultRow { trialId: string; system: string; scenario: string; pair: string; outcome: string; exclusionReason?: string | null;
  outcomeEquivalent?: boolean | null; outcomeReasons?: string[]; duplicateTrigger?: ProofTrial["duplicateTrigger"] }

async function loadCampaign(dir: string): Promise<{ manifest: ProofManifest; trials: ProofTrial[] }> {
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as ProofManifest;
  const results = (await readFile(join(dir, "results.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as ResultRow);
  const evidence = new Map((await readFile(join(dir, "evidence.jsonl"), "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line) as { trialId: string; events: ProofEvent[] }).map((row) => [row.trialId, row.events]));
  const trials = results.map((row) => ({
    trialId: row.trialId, system: row.system, scenario: row.scenario, pair: row.pair, outcome: row.outcome,
    exclusionReason: row.exclusionReason ?? null, outcomeEquivalent: row.outcomeEquivalent ?? null, outcomeReasons: row.outcomeReasons ?? [],
    duplicateTrigger: row.duplicateTrigger ?? null, events: evidence.get(row.trialId) ?? [],
  }));
  return { manifest, trials };
}

/** Writes token-proof.json and token-proof.md; returns the headline lines for the console. */
export async function writeTokenProof(dir: string): Promise<string[]> {
  const { manifest, trials } = await loadCampaign(dir);
  const result = computeProof(manifest, trials, manifest.seed ?? 42);
  await writeFile(join(dir, "token-proof.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(dir, "token-proof.md"), renderProof(result, manifest));
  return [
    ...(result.notProof ? ["NOT PROOF: scripted smoke rehearsal (estimated tokens)."] : []),
    ...result.cells.filter((c) => c.vsA1 && c.vsA1.verdict !== "is A1").map((c) =>
      `${c.scenario} ${c.system}: wastes ${c.wasted.mean}/run vs A1 ${result.cells.find((x) => x.scenario === c.scenario && x.system === "A1")?.wasted.mean ?? "–"} (${c.vsA1!.verdict})`),
    `Token proof: ${join(dir, "token-proof.md")}`,
  ];
}

/** Re-derives normalized usage from one provider-result's raw provider payload. */
export function rederiveUsage(provider: string, raw: Record<string, unknown> | null | undefined) {
  if (provider === "groq") return normalizeGroqUsage(raw && Object.keys(raw).length ? raw : null);
  if (provider === "gemini") return normalizeGeminiUsage(raw && Object.keys(raw).length ? raw : null);
  return null; // scripted: estimated by construction, nothing to re-derive
}

/**
 * Offline verification: the evidence files match the hashes the manifest pinned; every
 * provider-reported usage figure re-derives from the provider's raw payload; and recomputing
 * the proof from the evidence reproduces token-proof.json exactly. Returns the mismatches.
 */
export async function verifyTokenProof(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const { manifest, trials } = await loadCampaign(dir);
  if (!manifest.evidenceSha256) problems.push("manifest has no evidenceSha256");
  else if (await sha256File(join(dir, "evidence.jsonl")) !== manifest.evidenceSha256) problems.push("evidence.jsonl does not match the manifest's evidenceSha256");
  if (!manifest.resultsSha256) problems.push("manifest has no resultsSha256");
  else if (await sha256File(join(dir, "results.jsonl")) !== manifest.resultsSha256) problems.push("results.jsonl does not match the manifest's resultsSha256");
  for (const trial of trials) {
    for (const event of trial.events.filter((e) => e.event === "provider-result")) {
      const provider = String(event.detail.provider ?? manifest.provider);
      const derived = rederiveUsage(provider, event.detail.rawUsage);
      if (!derived) continue;
      for (const field of ["inputTokens", "outputTokens", "cachedInputTokens", "reasoningTokens", "totalTokens", "provenance"] as const) {
        if ((derived[field] ?? null) !== (event.detail.usage?.[field] ?? null)) {
          problems.push(`${trial.trialId} ${event.operation}#${event.detail.turn}: ${field} ${String(event.detail.usage?.[field])} does not re-derive from the raw payload (${String(derived[field])})`);
        }
      }
    }
  }
  let stored: unknown = null;
  try { stored = JSON.parse(await readFile(join(dir, "token-proof.json"), "utf8")); } catch { problems.push("token-proof.json is missing"); }
  if (stored !== null && canonicalJson(stored) !== canonicalJson(computeProof(manifest, trials, manifest.seed ?? 42))) {
    problems.push("token-proof.json differs from the proof recomputed from evidence.jsonl");
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const verify = process.argv.includes("--verify");
  const dir = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  if (!dir) { console.error("Usage: token-proof.ts [--verify] <campaign directory>"); process.exit(2); }
  if (verify) {
    const problems = await verifyTokenProof(dir);
    if (problems.length) { for (const problem of problems) console.error(`MISMATCH ${problem}`); process.exit(1); }
    const { manifest } = await loadCampaign(dir);
    console.log(manifest.provider === "scripted"
      ? `Verified: hashes match and token-proof.json recomputes exactly (${dir}). Scripted provider: usage is estimated, so there is no provider payload to re-derive. NOT PROOF.`
      : `Verified: hashes match, every usage figure re-derives from the provider's raw payload, and token-proof.json recomputes exactly (${dir}).`);
  } else {
    for (const line of await writeTokenProof(dir)) console.log(line);
  }
}
