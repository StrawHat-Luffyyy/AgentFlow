import type { Database } from "@agentflow/db";
import { renewOperationLease, type ClaimedOperation } from "@agentflow/runtime";

/** This worker no longer holds the operation. Nothing it still does could be committed. */
export class LeaseLostError extends Error {
  constructor(reason: string) {
    super(`Operation lease lost: ${reason}`);
    this.name = "LeaseLostError";
  }
}

export interface HeldLease {
  /** Aborted with a LeaseLostError once the lease is lost, or can no longer be shown to be held. */
  readonly signal: AbortSignal;
  release(): void;
}

/**
 * Renews a claimed operation's lease until released. PostgreSQL decides who holds it; when
 * PostgreSQL cannot be reached, the lease counts as lost after `leaseMs` without a confirmed
 * renewal, since from then on another worker may claim the step.
 */
export function holdLease(options: {
  database: Database;
  operation: ClaimedOperation;
  leaseMs: number;
  heartbeatMs: number;
  /** performance.now() from before the claim was sent, so the lease is never thought longer than it is. */
  claimedAt: number;
  renew?: typeof renewOperationLease;
}): HeldLease {
  const { database, operation, leaseMs, heartbeatMs } = options;
  const renew = options.renew ?? renewOperationLease;
  const controller = new AbortController();
  let released = false;
  let heartbeat: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;

  const release = () => {
    released = true;
    clearTimeout(heartbeat);
    clearTimeout(expiry);
  };
  const lose = (reason: string) => {
    if (released) return;
    release();
    controller.abort(new LeaseLostError(reason));
  };
  const confirmedAt = (sentAt: number) => {
    clearTimeout(expiry);
    expiry = setTimeout(() => lose("no renewal was confirmed before it expired"), sentAt + leaseMs - performance.now());
    expiry.unref();
  };
  const beat = async () => {
    const sentAt = performance.now();
    try {
      const renewed = await renew(database, operation, leaseMs);
      if (released) return;
      if (!renewed) return lose("PostgreSQL refused to renew it");
      confirmedAt(sentAt);
    } catch (error) {
      if (released) return;
      console.error("Operation lease heartbeat failed", {
        operationId: operation.operationId,
        attemptId: operation.attemptId,
        error,
      });
    }
    schedule();
  };
  const schedule = () => {
    heartbeat = setTimeout(() => void beat(), heartbeatMs);
    heartbeat.unref();
  };

  confirmedAt(options.claimedAt);
  schedule();
  return { signal: controller.signal, release };
}
