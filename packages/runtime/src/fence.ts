import type { Transaction } from "@agentflow/db";
import type { ClaimedOperation } from "./claims.js";
import { ConflictError } from "./errors.js";

export type RunControl = "RUN" | "PAUSE_REQUESTED" | "PAUSED" | "CANCEL_REQUESTED";

/** What identifies one claim: who holds the step, and under which epoch. */
export type ClaimIdentity = Pick<
  ClaimedOperation,
  "runId" | "operationId" | "attemptId" | "workerId" | "leaseEpoch"
>;

/** Columns every fence reads, for queries that alias workflow_runs as `wr` and workflow_steps as `ws`. */
export const fenceColumnsSql = `wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
  ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
  (ws.lease_expires_at > now()) AS lease_valid`;

export interface FenceRow {
  lifecycle: string;
  control: string;
  deadline_valid: boolean;
  step_status: string;
  lease_owner: string | null;
  lease_epoch: number;
  lease_valid: boolean;
  /** Present when the query also locks the attempt. */
  attempt_status?: string;
}

export interface FenceAllowance {
  /** Run control values under which this commit is still wanted. */
  controls: readonly RunControl[];
  /** Set by commits that only record what happened, which must work after the run's deadline too. */
  expiredDeadline?: boolean;
}

/**
 * A pause takes effect when the running step finishes, so work a worker has already claimed keeps
 * going under PAUSE_REQUESTED. Cancellation is different: its results are always discarded.
 */
export const claimedWork: FenceAllowance = { controls: ["RUN", "PAUSE_REQUESTED"] };

/** For settling an attempt or its bill: allowed whatever the run was asked to do meanwhile. */
export const claimedSettlement: FenceAllowance = {
  controls: ["RUN", "PAUSE_REQUESTED", "PAUSED", "CANCEL_REQUESTED"],
  expiredDeadline: true,
};

/**
 * The one check every worker commit passes, on rows locked in the committing transaction. Rejects
 * unless the caller still holds the step's lease, under the epoch it claimed, in an open run.
 */
export function assertFence<Row extends FenceRow>(
  row: Row | undefined,
  claim: ClaimIdentity,
  allowance: FenceAllowance,
  subject: string,
): asserts row is Row {
  if (
    !row ||
    row.lifecycle !== "OPEN" ||
    !(allowance.controls as readonly string[]).includes(row.control) ||
    !(row.deadline_valid || allowance.expiredDeadline) ||
    row.step_status !== "RUNNING" ||
    row.lease_owner !== claim.workerId ||
    row.lease_epoch !== claim.leaseEpoch ||
    !row.lease_valid ||
    (row.attempt_status !== undefined && row.attempt_status !== "RUNNING")
  ) {
    throw new ConflictError(`${subject} rejected by lease fencing`);
  }
}

/** Locks the run, step and attempt of a claim and applies the fence to them. */
export async function lockClaim(
  transaction: Transaction,
  claim: ClaimIdentity,
  allowance: FenceAllowance,
  subject: string,
): Promise<void> {
  const locked = await transaction.query<FenceRow>(
    `SELECT ${fenceColumnsSql}, sa.status AS attempt_status
     FROM workflow_runs wr
     JOIN workflow_steps ws ON ws.run_id = wr.id
     JOIN step_attempts sa ON sa.step_id = ws.id
     WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
     FOR UPDATE OF wr, ws, sa`,
    [claim.runId, claim.operationId, claim.attemptId],
  );
  assertFence(locked.rows[0], claim, allowance, subject);
}
