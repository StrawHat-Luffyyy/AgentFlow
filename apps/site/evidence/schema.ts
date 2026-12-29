import { z } from "zod";

// Shapes of the files under evaluation-results/ that the site cites. Unknown keys are dropped;
// a missing or mistyped field fails the build, so schema drift is noticed, not rendered.

const interval = z.object({
  estimate: z.number(),
  lower: z.number(),
  upper: z.number(),
  confidence: z.number(),
});

export const measuredGroupSchema = z.object({
  system: z.string(),
  scenario: z.string(),
  trials: z.number().int().positive(),
  completion: interval,
  duplicateFree: interval,
  medianElapsedMs: z.number(),
  p95ElapsedMs: z.number(),
  p95RecoveryMs: z.number().nullable(),
  p95CheckpointMs: z.number().nullable(),
  repeatedLlmCalls: z.number(),
  duplicates: z.number(),
  invalidApprovals: z.number(),
  committedReexecutions: z.number(),
  outcomes: z.record(z.string(), z.number()),
  // Recorded by campaigns run after the LLM journal accounting landed (e.g. real-tool-research).
  journalReplays: z.number().optional(),
  tokensSavedByReplay: z.number().optional(),
});

export const simulatedGroupSchema = z.object({
  system: z.string(),
  scenario: z.string(),
  checkpointGranularity: z.number(),
  trials: z.number().int().positive(),
  completion: interval,
  duplicateFree: interval,
  medianElapsedMs: z.number(),
  p95ElapsedMs: z.number(),
  medianRepeatedOperations: z.number(),
  // Volatile baselines take no checkpoints, so the simulator records null for them.
  p95CheckpointMs: z.number().nullable(),
  duplicateEffects: z.number(),
  unknownOutcomes: z.number(),
});

export const measuredSummarySchema = z.object({ groups: z.array(measuredGroupSchema).min(1) });
export const simulatedSummarySchema = z.object({ groups: z.array(simulatedGroupSchema).min(1) });

export const measuredManifestSchema = z.object({
  campaign: z.string(),
  trials: z.number().int().positive(),
  systems: z.array(z.string()).min(1),
  scenarios: z.array(z.string()).min(1),
  sourceRevision: z.string(),
  sourceDiffHash: z.string().nullable(),
  workload: z.string().optional(),
  provider: z.string().optional(),
  callsPerRun: z.number().optional(),
  crashTurn: z.number().optional(),
});

export const simulatedManifestSchema = z.object({
  experimentId: z.string(),
  createdAt: z.string(),
  trials: z.number().int().positive(),
  systems: z.array(z.string()).min(1),
  scenarios: z.array(z.string()).min(1),
  manifestHash: z.string(),
});

// One DEMO trial from evidence.jsonl: boundary events, receiver rows, runtime snapshot.
export const demoTrialSchema = z.object({
  trialId: z.string(),
  events: z.array(
    z.object({
      event: z.string(),
      operation: z.string().nullable(),
      at: z.string(),
      detail: z.record(z.string(), z.unknown()),
    }),
  ),
  effects: z.array(z.object({ idempotency_key: z.string(), receipt_json: z.object({ status: z.string() }) })),
  runtimeEvidence: z.object({
    run: z.object({ lifecycle: z.string() }),
    attempts: z.object({
      attempts: z.array(
        z.object({
          stepKey: z.string(),
          stepPosition: z.number().int().nonnegative(),
          attemptNo: z.number().int().positive(),
          epoch: z.number().int().positive(),
          workerId: z.string(),
          status: z.string(),
        }),
      ),
    }),
    approvals: z.object({
      approvals: z.array(z.object({ status: z.string(), reviewerRole: z.string() })),
    }),
    toolExecutions: z.object({
      executions: z.array(z.object({ effectClass: z.string() })),
    }),
  }),
});

export type MeasuredGroup = z.infer<typeof measuredGroupSchema>;
export type SimulatedGroup = z.infer<typeof simulatedGroupSchema>;

export type Provenance = "measured" | "simulated";

export interface MeasuredCampaign {
  provenance: "measured";
  dir: string;
  title: string;
  trialsPerCondition: number;
  systems: string[];
  scenarios: string[];
  workload: string;
  provider: string;
  /** Multi-call workload only: LLM calls per run and the call the crash lands after. */
  callsPerRun: number | null;
  crashTurn: number | null;
  sourceRevision: string;
  dirtyTree: boolean;
  groups: MeasuredGroup[];
}

export interface SimulatedCampaign {
  provenance: "simulated";
  dir: string;
  title: string;
  trialsPerCondition: number;
  systems: string[];
  scenarios: string[];
  experimentId: string;
  manifestHash: string;
  groups: SimulatedGroup[];
}

export interface DemoAttempt {
  attemptNo: number;
  epoch: number;
  worker: string;
  status: string;
}

export interface DemoStep {
  position: number;
  key: string;
  kind: "operation" | "approval";
  attempts: DemoAttempt[];
  /** Fault injected while this step ran, if any (boundary name from the runner). */
  fault: string | null;
}

export interface DemoTrace {
  dir: string;
  /** UTC date of the run's first observed event, YYYY-MM-DD. */
  recordedOn: string;
  lifecycle: string;
  /** Duplicate effects the receiver ledger saw, from the campaign summary. */
  duplicates: number;
  steps: DemoStep[];
  faults: number;
  approvalSurvivedRestart: boolean;
  approvalStatus: string;
  reviewerRole: string;
  publishAttempts: number;
  receiverEffects: number;
  receiverStatus: string;
  /** Last segment of the receiver idempotency key: run:step:ordinal, shortened for display. */
  idempotencyKeyTail: string;
  p95RecoveryMs: number | null;
}

export interface Evidence {
  measured: MeasuredCampaign[];
  simulated: SimulatedCampaign[];
  demo: DemoTrace;
}
