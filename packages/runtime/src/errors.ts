import type { RunBudgetCheck } from "./usage.js";

export class NotFoundError extends Error {}

export class ConflictError extends Error {}

/** The caller is known but may not do this. */
export class ForbiddenError extends Error {}

/** The caller asked for more than this installation allows one owner. */
export class QuotaExceededError extends Error {}

export class RetryableOperationError extends Error {
  constructor(
    message: string,
    readonly code = "TRANSIENT_OPERATION_ERROR",
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export class PermanentOperationError extends Error {
  constructor(message: string, readonly code = "PERMANENT_OPERATION_ERROR") {
    super(message);
  }
}

export class AttemptTimeoutError extends Error {
  constructor(message = "Operation attempt deadline exceeded") {
    super(message);
  }
}

export class UnknownEffectError extends Error {
  constructor(message: string, readonly causeValue?: unknown) {
    super(message);
  }
}

/** Thrown by an external write that knows the receiver never got it, so its outcome is not in doubt. */
export class WriteNotSentError extends Error {
  constructor(message: string, readonly retryable: boolean, options?: ErrorOptions) {
    super(message, options);
  }
}

/**
 * Thrown by the worker after enforceRunBudget has already moved the run to
 * BUDGET_EXCEEDED. The run is terminal, so this must not go through failure settlement.
 */
export class BudgetExceededError extends Error {
  constructor(readonly check: RunBudgetCheck) {
    super(`Run budget exceeded (${check.phase})`);
    this.name = "BudgetExceededError";
  }
}
