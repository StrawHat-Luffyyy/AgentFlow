import type { Evidence, MeasuredCampaign, MeasuredGroup, SimulatedCampaign } from "./schema.js";

// Pure functions from loaded evidence to the figures the pages render. Pages never hold a literal
// result; they render these values with the campaign directory each one came from.

export interface Figure<T> {
  value: T;
  /** Campaign directory under evaluation-results/. */
  source: string;
  provenance: "measured" | "simulated";
}

export function measuredCampaign(evidence: Evidence, dir: string): MeasuredCampaign {
  const campaign = evidence.measured.find((candidate) => candidate.dir === dir);
  if (!campaign) throw new Error(`derive: measured campaign ${dir} is not loaded`);
  return campaign;
}

export function simulatedCampaign(evidence: Evidence, dir: string): SimulatedCampaign {
  const campaign = evidence.simulated.find((candidate) => candidate.dir === dir);
  if (!campaign) throw new Error(`derive: simulated campaign ${dir} is not loaded`);
  return campaign;
}

export function group(campaign: MeasuredCampaign, system: string, scenario: string): MeasuredGroup {
  const found = campaign.groups.find((candidate) => candidate.system === system && candidate.scenario === scenario);
  if (!found) throw new Error(`derive: ${campaign.dir} has no ${system}/${scenario} group`);
  return found;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** A1 across the primary matrix: duplicates and committed re-executions summed over every trial. */
export function a1PrimaryTotals(evidence: Evidence) {
  const campaign = measuredCampaign(evidence, "real-primary-matrix");
  const groups = campaign.groups.filter((candidate) => candidate.system === "A1");
  return {
    source: campaign.dir,
    provenance: "measured" as const,
    trials: sum(groups.map((candidate) => candidate.trials)),
    duplicates: sum(groups.map((candidate) => candidate.duplicates)),
    committedReexecutions: sum(groups.map((candidate) => candidate.committedReexecutions)),
    scenarios: groups.map((candidate) => candidate.scenario),
    trialsPerCondition: campaign.trialsPerCondition,
  };
}

/** A0 (no receiver cooperation): trials that duplicated the effect, per scenario. */
export function a0Duplicates(evidence: Evidence, scenario: "E5" | "E6") {
  const campaign = measuredCampaign(evidence, "real-a0-ablation");
  const found = group(campaign, "A0", scenario);
  return { source: campaign.dir, provenance: "measured" as const, duplicates: found.duplicates, trials: found.trials };
}

/** Range of per-condition p95 checkpoint commit times for A1 in the primary matrix, in ms. */
export function a1CheckpointP95Range(evidence: Evidence) {
  const campaign = measuredCampaign(evidence, "real-primary-matrix");
  const values = campaign.groups
    .filter((candidate) => candidate.system === "A1" && candidate.p95CheckpointMs !== null)
    .map((candidate) => candidate.p95CheckpointMs as number);
  if (values.length === 0) throw new Error("derive: no A1 checkpoint timings");
  return { source: campaign.dir, provenance: "measured" as const, min: Math.min(...values), max: Math.max(...values) };
}

/** DBOS on the common subset: summed duplicates and committed re-executions. */
export function dbosTotals(evidence: Evidence) {
  const campaign = measuredCampaign(evidence, "real-dbos-reference");
  return {
    source: campaign.dir,
    provenance: "measured" as const,
    trials: sum(campaign.groups.map((candidate) => candidate.trials)),
    duplicates: sum(campaign.groups.map((candidate) => candidate.duplicates)),
    committedReexecutions: sum(campaign.groups.map((candidate) => candidate.committedReexecutions)),
    scenarios: campaign.scenarios,
  };
}

/** Multi-call workload, one scenario: repeated LLM calls per run for each system (group totals / trials). */
export function repeatedCallsPerRun(evidence: Evidence, scenario: string) {
  const campaign = measuredCampaign(evidence, "real-tool-research");
  return {
    source: campaign.dir,
    provenance: "measured" as const,
    callsPerRun: campaign.callsPerRun,
    crashTurn: campaign.crashTurn,
    rows: campaign.systems.map((system) => {
      const found = group(campaign, system, scenario);
      return { system, perRun: found.repeatedLlmCalls / found.trials, trials: found.trials };
    }),
  };
}

/** Outcome of a primary-matrix condition, for the crash replay. */
export function primaryOutcome(evidence: Evidence, system: string, scenario: string) {
  const campaign = measuredCampaign(evidence, "real-primary-matrix");
  const found = group(campaign, system, scenario);
  return {
    source: campaign.dir,
    provenance: "measured" as const,
    trials: found.trials,
    outcomes: found.outcomes,
    duplicates: found.duplicates,
    repeatedLlmCalls: found.repeatedLlmCalls,
    committedReexecutions: found.committedReexecutions,
    p95RecoveryMs: found.p95RecoveryMs,
  };
}

/** Upper 95% Wilson bound on the failure rate when no failures were seen in n trials (from the stored interval). */
export function zeroFailureUpperBound(found: MeasuredGroup): number {
  return 1 - found.duplicateFree.lower;
}

/** Total modelled trials in a simulator campaign. */
export function simulatedTrials(evidence: Evidence, dir: string) {
  const campaign = simulatedCampaign(evidence, dir);
  return { source: campaign.dir, provenance: "simulated" as const, trials: sum(campaign.groups.map((candidate) => candidate.trials)) };
}

/** Total measured trials across the matrix-style campaigns (DEMO runs excluded). */
export function measuredTrials(evidence: Evidence) {
  const campaigns = evidence.measured.filter((campaign) => !campaign.scenarios.includes("DEMO"));
  return sum(campaigns.flatMap((campaign) => campaign.groups.map((candidate) => candidate.trials)));
}
