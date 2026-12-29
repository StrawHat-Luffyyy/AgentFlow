import type { LLMResponse } from "./types.js";

export type ProviderErrorClass = "TRANSIENT" | "PERMANENT" | "TIMEOUT";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly errorClass: ProviderErrorClass,
    readonly code: string,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
    readonly outcomeUnknown = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProviderError";
  }
}

export class HarnessValidationError extends Error {
  constructor(message: string, readonly code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HarnessValidationError";
  }
}

/** A provider answered and billed, but its response cannot be used. Carries it so the bill is still recorded. */
export class UnusableResponseError extends HarnessValidationError {
  constructor(message: string, code: string, readonly response: LLMResponse, options?: ErrorOptions) {
    super(message, code, options);
    this.name = "UnusableResponseError";
  }
}

/** A tool did not answer in its time limit. Agent tools have no side effects, so the attempt can be repeated. */
export class ToolTimeoutError extends Error {
  constructor(tool: string, timeoutMs: number) {
    super(`Tool ${tool} did not finish within ${timeoutMs} ms`);
    this.name = "ToolTimeoutError";
  }
}

export class TurnLimitError extends HarnessValidationError {
  constructor(turn: number, maxTurns: number) {
    super(`Agent turn ${turn} exceeds the configured maximum of ${maxTurns}`, "TURN_LIMIT_EXCEEDED");
    this.name = "TurnLimitError";
  }
}
