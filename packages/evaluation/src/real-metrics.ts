/** Pure extraction of LLM token metrics from a trial's evaluation events. */

export interface EvaluationEventLike {
  event: string;
  operation: string | null;
  detail: Record<string, any>;
}

export interface LlmEventMetrics {
  llmCalls: number;
  repeatedLlmCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** Input + output of every provider result, i.e. what the provider billed (or estimated). */
  billedTokens: number;
  /** Tokens of results beyond the first per LLM call (step + turn): work paid for twice. */
  repeatedTokens: number;
  /** Provider calls that returned no result (errors), and how many of those were HTTP 429. */
  providerErrors: number;
  rateLimitedCalls: number;
  /** Provenance values actually reported by the provider, sorted (e.g. ["reported"]). */
  usageProvenance: string[];
  resolvedModels: string[];
  /**
   * Provider results without provider-reported usage (provenance other than "reported", or a
   * null input/output count). They count as 0 above, so a token proof must exclude the trial.
   */
  unreportedCalls: number;
  /** Time spent waiting for the campaign token pacer: not part of the system's latency. */
  pacingWaitMs: number;
}

export function llmEventMetrics(events: readonly EvaluationEventLike[]): LlmEventMetrics {
  const starts = events.filter((e) => e.event === "provider-start");
  const results = events.filter((e) => e.event === "provider-result");
  const errors = events.filter((e) => e.event === "provider-error");
  const tokensOf = (e: EvaluationEventLike) =>
    (e.detail.usage?.inputTokens ?? 0) + (e.detail.usage?.outputTokens ?? 0);
  // One logical LLM call = a step plus its 1-based turn in the agent loop. Events recorded
  // before turns were tracked have no turn: they were all single-call steps, so turn 1.
  const callKey = (e: EvaluationEventLike) => `${e.operation ?? ""}#${Number(e.detail.turn ?? 1)}`;
  const seen = new Set<string>();
  let repeatedTokens = 0;
  for (const result of results) {
    const key = callKey(result);
    if (seen.has(key)) repeatedTokens += tokensOf(result);
    seen.add(key);
  }
  const inputTokens = results.reduce((sum, e) => sum + (e.detail.usage?.inputTokens ?? 0), 0);
  const outputTokens = results.reduce((sum, e) => sum + (e.detail.usage?.outputTokens ?? 0), 0);
  return {
    llmCalls: starts.length,
    repeatedLlmCalls: starts.length - new Set(starts.map(callKey)).size,
    inputTokens,
    outputTokens,
    billedTokens: inputTokens + outputTokens,
    repeatedTokens,
    providerErrors: errors.length,
    rateLimitedCalls: errors.filter((e) => e.detail.status === 429).length,
    usageProvenance: [...new Set(results.map((e) => String(e.detail.usage?.provenance ?? "unknown")))].sort(),
    resolvedModels: [...new Set(results.map((e) => e.detail.resolvedModel).filter((m): m is string => typeof m === "string"))].sort(),
    unreportedCalls: results.filter((e) => !hasReportedUsage(e)).length,
    pacingWaitMs: events.filter((e) => e.event === "pacing-wait").reduce((sum, e) => sum + Number(e.detail.waitedMs ?? 0), 0),
  };
}

/** True when a provider-result carries usage the provider itself reported, with both counts. */
export function hasReportedUsage(result: EvaluationEventLike): boolean {
  const usage = result.detail.usage;
  return usage?.provenance === "reported" && Number.isInteger(usage.inputTokens) && Number.isInteger(usage.outputTokens);
}
