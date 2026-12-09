/** Dry-run projection and the campaign-wide cost guard (brief §3.3). Pure, so unit-testable. */
import { usageCostUsd, type ModelPrice } from "@agentflow/shared";

export interface CampaignShape {
  systems: readonly string[];
  scenarios: readonly string[];
  trials: number;
  /** Projected input + output tokens per LLM call (a planning estimate, never reported as usage). */
  tokensPerCall: number;
  /** LLM calls per fault-free run of the reference workflow. */
  callsPerRun?: number;
  /** Process restarts allowed per trial (each can repeat every call once in the worst case). */
  maxRestarts?: number;
  /** Calls rejected per trial in E8 (counted as calls, not billed). */
  e8RejectedCalls?: number;
}

export interface CampaignProjection {
  runs: number;
  expectedCalls: number;
  upperBoundCalls: number;
  expectedTokens: number;
  upperBoundTokens: number;
  expectedCostUsd: number | null;
  upperBoundCostUsd: number | null;
}

/**
 * Expected = every run makes its fault-free calls once (E8 adds the rejected retries,
 * which are not billed). Upper bound = every allowed restart repeats every call.
 */
export function projectCampaign(shape: CampaignShape, price: ModelPrice | null): CampaignProjection {
  const callsPerRun = shape.callsPerRun ?? 2;
  const maxRestarts = shape.maxRestarts ?? 3;
  const rejected = shape.e8RejectedCalls ?? 2;
  const runs = shape.systems.length * shape.scenarios.length * shape.trials;
  const e8Runs = shape.systems.length * shape.scenarios.filter((s) => s === "E8").length * shape.trials;
  const expectedBilledCalls = runs * callsPerRun;
  const upperBilledCalls = runs * callsPerRun * (1 + maxRestarts);
  const cost = (tokens: number) => price
    // Planning estimate: split tokens evenly between input and output.
    ? usageCostUsd({ inputTokens: tokens / 2, outputTokens: tokens / 2, cachedInputTokens: 0 }, price)
    : null;
  return {
    runs,
    expectedCalls: expectedBilledCalls + e8Runs * rejected,
    upperBoundCalls: upperBilledCalls + e8Runs * rejected,
    expectedTokens: expectedBilledCalls * shape.tokensPerCall,
    upperBoundTokens: upperBilledCalls * shape.tokensPerCall,
    expectedCostUsd: cost(expectedBilledCalls * shape.tokensPerCall),
    upperBoundCostUsd: cost(upperBilledCalls * shape.tokensPerCall),
  };
}

/** True when the campaign must stop before starting another trial. */
export function costGuardTripped(spentTokens: number, maxCampaignTokens: number | null): boolean {
  return maxCampaignTokens !== null && spentTokens >= maxCampaignTokens;
}

export function renderProjection(shape: CampaignShape, projection: CampaignProjection, label: string): string {
  const money = (value: number | null) => (value === null ? "n/a (no configured price)" : `$${value.toFixed(4)}`);
  return [
    `Dry run: ${label}`,
    `  systems   ${shape.systems.join(", ")}`,
    `  scenarios ${shape.scenarios.join(", ")}`,
    `  trials    ${shape.trials} per condition -> ${projection.runs} runs`,
    `  LLM calls expected ${projection.expectedCalls}, upper bound ${projection.upperBoundCalls}`,
    `  tokens    expected ${projection.expectedTokens}, upper bound ${projection.upperBoundTokens} (at ${shape.tokensPerCall} per call, an estimate)`,
    `  cost      expected ${money(projection.expectedCostUsd)}, upper bound ${money(projection.upperBoundCostUsd)}`,
    "Nothing was started and nothing was spent.",
  ].join("\n");
}

/**
 * Per-request limits of live models, from the provider's own model page. The dry run fails
 * when a planned request cannot fit, rather than discovering it mid-campaign.
 */
export const modelLimits: Record<string, { contextWindowTokens: number; maxOutputTokens: number; source: string }> = {
  "groq/openai/gpt-oss-120b": {
    contextWindowTokens: 131_072, maxOutputTokens: 65_536,
    source: "https://console.groq.com/docs/model/openai/gpt-oss-120b (read 2026-12-08)",
  },
};

/** One cell group of the proof matrix: a scenario, the systems it runs, and trials per system. */
export interface ProofCell { scenario: string; systems: readonly string[]; trials: number }

/**
 * Planning estimate of extra (repeated) LLM calls per run, by system and scenario, for a
 * workflow of two single-call agent steps. Used only to size the budget; measured repeats
 * come from provider results.
 */
export function plannedRepeatCalls(system: string, scenario: string): number {
  const durableJournal = system === "A1" || system === "C1";
  const stepCheckpoint = system === "N1" || system === "C2" || system === "DBOS";
  switch (scenario) {
    case "E1": return durableJournal || stepCheckpoint ? 0 : 1; // pricing redone after the restart
    case "E2B": case "E9": return durableJournal ? 0 : 1; // the accepted features call is redone
    case "D1": return system === "A1" || system === "C1" || stepCheckpoint ? 0 : 2; // whole run again
    case "D1-concurrent": return system === "A1" || system === "DBOS" ? 0 : 2;
    default: return 0;
  }
}

export interface ProofProjectionInput {
  cells: readonly ProofCell[];
  /** Planning tokens per call (or measured, with --calibrate-from). */
  tokensPerCall: number;
  callsPerRun?: number;
  tpmLimit: number | null;
  minTrialIntervalMs: number;
  /** Process startup, approvals and polling per trial: a planning constant. */
  overheadMsPerTrial?: number;
  /** Largest single request N0-history sends (prompt), and the output allowed with it. */
  maxHistoryPromptTokens: number | null;
  maxOutputTokens: number;
  /** Per-request cap: min(model context window, TPM limit). */
  requestCapTokens: number | null;
}

export interface ProofProjection {
  cells: Array<{ scenario: string; system: string; trials: number; expectedCalls: number; expectedTokens: number }>;
  runs: number;
  expectedCalls: number;
  expectedTokens: number;
  /** Every restart repeating every call (the cost guard's worst case). */
  upperBoundTokens: number;
  /** Wall-clock when the TPM limit is the bottleneck, plus per-trial overhead and gaps. */
  projectedWallClockMs: number;
  maxHistoryRequestTokens: number | null;
  /** Non-empty when a planned request cannot be served: the dry run then fails. */
  violations: string[];
}

export function projectProof(input: ProofProjectionInput): ProofProjection {
  const callsPerRun = input.callsPerRun ?? 2;
  const cells = input.cells.flatMap((cell) => cell.systems.map((system) => {
    const calls = (callsPerRun + plannedRepeatCalls(system, cell.scenario)) * cell.trials;
    return { scenario: cell.scenario, system, trials: cell.trials, expectedCalls: calls, expectedTokens: calls * input.tokensPerCall };
  }));
  const runs = cells.reduce((sum, cell) => sum + cell.trials, 0);
  const expectedCalls = cells.reduce((sum, cell) => sum + cell.expectedCalls, 0);
  const expectedTokens = expectedCalls * input.tokensPerCall;
  const upperBoundTokens = runs * callsPerRun * 2 * (1 + 3) * input.tokensPerCall;
  const pacedMs = input.tpmLimit ? (expectedTokens / input.tpmLimit) * 60_000 : 0;
  const overheadMs = runs * ((input.overheadMsPerTrial ?? 10_000) + input.minTrialIntervalMs);
  const maxHistoryRequestTokens = input.maxHistoryPromptTokens === null ? null : input.maxHistoryPromptTokens + input.maxOutputTokens;
  const violations: string[] = [];
  if (maxHistoryRequestTokens !== null && input.requestCapTokens !== null && maxHistoryRequestTokens > input.requestCapTokens) {
    violations.push(`N0-history's largest request (${maxHistoryRequestTokens} tokens incl. max output) exceeds the per-request cap of ${input.requestCapTokens}`);
  }
  if (input.tpmLimit !== null && input.tokensPerCall > input.tpmLimit) {
    violations.push(`one call (${input.tokensPerCall} tokens) exceeds the TPM limit ${input.tpmLimit}`);
  }
  return { cells, runs, expectedCalls, expectedTokens, upperBoundTokens,
    projectedWallClockMs: Math.max(pacedMs, 0) + overheadMs, maxHistoryRequestTokens, violations };
}

export function renderProofProjection(projection: ProofProjection, label: string, notes: readonly string[]): string {
  const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;
  return [
    `Dry run (token proof): ${label}`,
    ...projection.cells.map((cell) => `  ${cell.scenario.padEnd(14)} ${cell.system.padEnd(11)} ${String(cell.trials).padStart(2)} trials  ~${cell.expectedCalls} calls  ~${cell.expectedTokens} tokens`),
    `  total     ${projection.runs} runs, ~${projection.expectedCalls} LLM calls`,
    `  tokens    expected ~${projection.expectedTokens}, upper bound ${projection.upperBoundTokens} (planning estimates, never reported as usage)`,
    `  time      ~${minutes(projection.projectedWallClockMs)} wall-clock at the TPM limit`,
    `  N0-history largest request: ${projection.maxHistoryRequestTokens === null ? "n/a (N0-history not in the matrix)" : `~${projection.maxHistoryRequestTokens} tokens incl. max output`}`,
    ...notes.map((note) => `  note      ${note}`),
    ...projection.violations.map((violation) => `  FAIL      ${violation}`),
    projection.violations.length ? "Dry run failed: fix the matrix or limits before spending tokens." : "Nothing was started and nothing was spent.",
  ].join("\n");
}
