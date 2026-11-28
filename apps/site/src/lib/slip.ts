import type { DemoTrace } from "../../evidence/schema.js";

export type ScanTone = "committed" | "exception" | "approval";

export interface ScanRow {
  id: string;
  ordinal: string;
  epoch: number | null;
  step: string;
  note: string | null;
  status: string;
  tone: ScanTone;
}

const FAULT_NOTES: Record<string, string> = {
  "before-operation": "worker killed (SIGKILL) before the step ran",
  "after-receiver-commit": "worker killed (SIGKILL) after the receiver committed",
};

export const ordinal = (position: number) => String(position + 1).padStart(2, "0");

/** One scan entry per attempt, in run order; the approval gate is its own entry. */
export function scanRows(trace: DemoTrace): ScanRow[] {
  return trace.steps.flatMap((step): ScanRow[] => {
    if (step.kind === "approval") {
      return [
        {
          id: `${step.key}`,
          ordinal: ordinal(step.position),
          epoch: null,
          step: step.key,
          note: trace.approvalSurvivedRestart ? "pending approval held across an API restart" : null,
          status: trace.approvalStatus,
          tone: "approval",
        },
      ];
    }
    return step.attempts.map((attempt, index) => {
      const failed = attempt.status !== "SUCCEEDED";
      const faultHere = failed && index === 0 && step.fault !== null;
      return {
        id: `${step.key}#${attempt.attemptNo}`,
        ordinal: ordinal(step.position),
        epoch: attempt.epoch,
        step: step.key,
        note: faultHere
          ? (FAULT_NOTES[step.fault!] ?? `worker killed (SIGKILL) at ${step.fault}`)
          : attempt.attemptNo > 1
            ? "resumed by a new worker"
            : null,
        status: failed ? attempt.status : "COMMITTED",
        tone: failed ? "exception" : "committed",
      };
    });
  });
}
