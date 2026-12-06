import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ZodType } from "zod";
import {
  demoTrialSchema,
  measuredManifestSchema,
  measuredSummarySchema,
  simulatedManifestSchema,
  simulatedSummarySchema,
  type DemoStep,
  type DemoTrace,
  type Evidence,
  type MeasuredCampaign,
  type SimulatedCampaign,
} from "./schema.js";

// Exactly the campaigns README §15 cites. Titles are descriptions only; every count is read from the files.
export const MEASURED_CAMPAIGNS = [
  { dir: "real-primary-matrix", title: "Primary matrix" },
  { dir: "real-a0-ablation", title: "A0 receiver ablation" },
  { dir: "real-dbos-reference", title: "DBOS reference" },
  { dir: "real-tool-research", title: "Multi-call workload" },
  { dir: "real-1791004304094-c27bb567", title: "Acceptance demo" },
  { dir: "real-demo-audit-20261004", title: "Demo re-run, final audit" },
] as const;

export const SIMULATED_CAMPAIGNS = [
  { dir: "e5-safety-1000", title: "E5 safety sweep" },
  { dir: "granularity-ablation", title: "Checkpoint granularity model" },
] as const;

/** The DEMO run drawn in the landing page's framed run preview. */
export const DEMO_CAMPAIGN = "real-demo-audit-20261004";

export interface LoadedEvidence {
  evidence: Evidence;
  sourceFiles: string[];
}

export class EvidenceError extends Error {
  constructor(message: string) {
    super(`evidence: ${message}`);
    this.name = "EvidenceError";
  }
}

export function loadEvidence(repoRoot: string): LoadedEvidence {
  const resultsDir = join(repoRoot, "evaluation-results");
  const sourceFiles: string[] = [];

  const read = <T>(dir: string, file: string, schema: ZodType<T>): T => {
    const path = join(resultsDir, dir, file);
    if (!existsSync(path)) throw new EvidenceError(`${dir}/${file} is missing; the site cites it.`);
    sourceFiles.push(path);
    const text = readFileSync(path, "utf8").trim();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new EvidenceError(`${dir}/${file} is not valid JSON: ${(error as Error).message}`);
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new EvidenceError(`${dir}/${file} does not match the expected shape at ${issue?.path.join(".") || "(root)"}: ${issue?.message}`);
    }
    return parsed.data;
  };

  const measured: MeasuredCampaign[] = MEASURED_CAMPAIGNS.map(({ dir, title }) => {
    const manifest = read(dir, "manifest.json", measuredManifestSchema);
    const summary = read(dir, "summary.json", measuredSummarySchema);
    return {
      provenance: "measured",
      dir,
      title,
      trialsPerCondition: manifest.trials,
      systems: manifest.systems,
      scenarios: manifest.scenarios,
      workload: manifest.workload ?? "cloud-comparison",
      provider: manifest.provider ?? "scripted",
      callsPerRun: manifest.callsPerRun ?? null,
      crashTurn: manifest.crashTurn ?? null,
      sourceRevision: manifest.sourceRevision,
      dirtyTree: manifest.sourceDiffHash !== null,
      groups: summary.groups,
    };
  });

  const simulated: SimulatedCampaign[] = SIMULATED_CAMPAIGNS.map(({ dir, title }) => {
    const manifest = read(dir, "manifest.json", simulatedManifestSchema);
    const summary = read(dir, "summary.json", simulatedSummarySchema);
    return {
      provenance: "simulated",
      dir,
      title,
      trialsPerCondition: manifest.trials,
      systems: manifest.systems,
      scenarios: manifest.scenarios,
      experimentId: manifest.experimentId,
      manifestHash: manifest.manifestHash,
      groups: summary.groups,
    };
  });

  const demoCampaign = measured.find((campaign) => campaign.dir === DEMO_CAMPAIGN);
  const demoGroup = demoCampaign?.groups.find((group) => group.scenario === "DEMO");
  if (!demoGroup) throw new EvidenceError(`${DEMO_CAMPAIGN} has no DEMO group.`);
  const demoTrial = read(DEMO_CAMPAIGN, "evidence.jsonl", demoTrialSchema);

  return {
    evidence: {
      measured,
      simulated,
      demo: buildDemoTrace(demoTrial, { p95RecoveryMs: demoGroup.p95RecoveryMs, duplicates: demoGroup.duplicates }),
    },
    sourceFiles,
  };
}

type DemoTrial = ReturnType<typeof demoTrialSchema.parse>;

export function buildDemoTrace(
  trial: DemoTrial,
  { p95RecoveryMs, duplicates }: { p95RecoveryMs: number | null; duplicates: number },
): DemoTrace {
  const { attempts } = trial.runtimeEvidence.attempts;
  const byPosition = new Map<number, DemoStep>();
  for (const attempt of attempts) {
    const step = byPosition.get(attempt.stepPosition) ?? {
      position: attempt.stepPosition,
      key: attempt.stepKey,
      kind: "operation" as const,
      attempts: [],
      fault: null,
    };
    step.attempts.push({ attemptNo: attempt.attemptNo, epoch: attempt.epoch, worker: attempt.workerId, status: attempt.status });
    byPosition.set(attempt.stepPosition, step);
  }

  // The approval gate holds no worker, so it has no attempt row: it fills the one gap in the positions.
  const approvalEvent = trial.events.find((event) => event.event === "pending-approval-before-restart");
  const maxPosition = Math.max(...byPosition.keys());
  const gaps = Array.from({ length: maxPosition + 1 }, (_, index) => index).filter((index) => !byPosition.has(index));
  if (!approvalEvent?.operation || gaps.length !== 1) {
    throw new EvidenceError(`DEMO trace: expected one approval step filling one position gap, found ${gaps.length}.`);
  }
  byPosition.set(gaps[0]!, { position: gaps[0]!, key: approvalEvent.operation, kind: "approval", attempts: [], fault: null });

  const faults = trial.events.filter((event) => event.event === "fault");
  for (const fault of faults) {
    const step = [...byPosition.values()].find((candidate) => candidate.key === fault.operation);
    if (!step) throw new EvidenceError(`DEMO trace: fault on unknown step ${String(fault.operation)}.`);
    step.fault = String(fault.detail.boundary ?? "unknown");
  }

  for (const step of byPosition.values()) step.attempts.sort((a, b) => a.attemptNo - b.attemptNo);
  const steps = [...byPosition.values()].sort((a, b) => a.position - b.position);

  const approval = trial.runtimeEvidence.approvals.approvals[0];
  const effect = trial.effects[0];
  if (!approval || !effect) throw new EvidenceError("DEMO trace: missing approval or receiver effect.");
  const keyParts = effect.idempotency_key.split(":");

  const firstEvent = trial.events[0];
  if (!firstEvent) throw new EvidenceError("DEMO trace: no events.");

  return {
    dir: DEMO_CAMPAIGN,
    recordedOn: firstEvent.at.slice(0, 10),
    lifecycle: trial.runtimeEvidence.run.lifecycle,
    duplicates,
    steps,
    faults: faults.length,
    approvalSurvivedRestart: trial.events.some((event) => event.event === "pending-approval-after-restart"),
    approvalStatus: approval.status,
    reviewerRole: approval.reviewerRole,
    publishAttempts: trial.runtimeEvidence.toolExecutions.executions.length,
    receiverEffects: trial.effects.length,
    receiverStatus: effect.receipt_json.status,
    idempotencyKeyTail: keyParts.slice(-2).map((part) => part.slice(0, 8)).join(":"),
    p95RecoveryMs,
  };
}
