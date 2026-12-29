import { randomUUID } from "node:crypto";
import { type Database, type Transaction, withTransaction } from "@agentflow/db";
import { setExecutionSpanAttributes, tracer } from "@agentflow/shared";
import type { ClaimedOperation } from "./claims.js";
import {
  allowsClaimedWork,
  assertRunOwned,
  hash,
  nextEventSequence,
  type Queryable,
  type TenantScope,
} from "./core.js";
import { ConflictError } from "./errors.js";

export interface BeginHarnessLlmInput {
  ordinal: number;
  turn: number;
  maxTurns: number;
  provider: string;
  adapterVersion: string;
  model: string;
  /** Legacy (v1) hash input: the provider request without tools. */
  request: Record<string, unknown>;
  /**
   * v2 hash input: everything that determines the provider response (provider,
   * adapter version, model, instructions, messages, tool definitions, params,
   * opaque state). When present, new journal rows are bound to sha256 of its
   * canonical JSON so a response is never replayed for a different request.
   */
  journalKey?: Record<string, unknown>;
}

export interface HarnessReplaySavedUsage {
  sourceProviderCallId: string;
  provenance: "reported" | "estimated" | "unknown";
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export type HarnessCacheLookup = "HIT" | "MISS" | "OFF";

export type BegunHarnessLlmOperation =
  | {
      replayed: true;
      harnessOperationId: string;
      output: Record<string, unknown>;
      continuationState: Record<string, unknown> | null;
      savedUsage: HarnessReplaySavedUsage | null;
      /** Set when this request was answered from the response cache rather than the journal. */
      cacheHit: { scope: "run" | "version"; sourceHarnessOperationId: string } | null;
    }
  | {
      replayed: false;
      harnessOperationId: string;
      providerCallId: string;
      logicalOperationId: string;
      /** Earlier IN_FLIGHT calls whose outcome was lost (journal_orphaned) and are re-issued now. */
      orphanedCalls: number;
      /** Cache decision for this logical operation; null for legacy (v1-hash) operations. */
      cacheLookup: HarnessCacheLookup | null;
    };

/** Journal hash for an LLM request. v2 covers provider, tools, and params; v1 is the legacy request hash. */
export function harnessLlmRequestHash(
  input: Pick<BeginHarnessLlmInput, "request" | "journalKey">,
  version: 1 | 2,
): string | null {
  if (version === 1) return hash(input.request);
  return input.journalKey === undefined ? null : hash(input.journalKey);
}

/**
 * Creates one durable LLM logical operation and one physical provider-call record.
 * A completed logical operation is replayed without contacting the provider again;
 * each replaying attempt is recorded in harness_replays with the tokens it saved.
 */
export async function beginHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessLlmInput,
): Promise<BegunHarnessLlmOperation> {
  return tracer.startActiveSpan("agentflow.harness.llm.begin", async (span) => {
    try {
      setExecutionSpanAttributes(span, {
        runId: operation.runId,
        stepId: operation.operationId,
        stepKey: operation.nodeKey,
        attemptId: operation.attemptId,
        leaseEpoch: operation.leaseEpoch,
      });
      const begun = await beginHarnessLlmOperationInTransaction(database, operation, input);
      const savedTokens = begun.replayed
        ? (begun.savedUsage?.inputTokens ?? 0) + (begun.savedUsage?.outputTokens ?? 0)
        : 0;
      if (begun.replayed && begun.cacheHit) {
        span.setAttribute("agentflow.llm.journal.replayed", false);
        span.setAttribute("agentflow.llm.cache.result", "hit");
        span.setAttribute("agentflow.llm.cache.scope", begun.cacheHit.scope);
        span.setAttribute("agentflow.llm.tokens_saved_by_cache", savedTokens);
      } else if (begun.replayed) {
        span.setAttribute("agentflow.llm.journal.replayed", true);
        span.setAttribute("agentflow.llm.tokens_saved_by_replay", savedTokens);
      } else {
        span.setAttribute("agentflow.llm.journal.replayed", false);
        span.setAttribute("agentflow.llm.journal.orphaned_calls", begun.orphanedCalls);
        if (begun.cacheLookup) span.setAttribute("agentflow.llm.cache.result", begun.cacheLookup.toLowerCase());
      }
      return begun;
    } finally {
      span.end();
    }
  });
}

async function beginHarnessLlmOperationInTransaction(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessLlmInput,
): Promise<BegunHarnessLlmOperation> {
  if (operation.kind !== "AGENT") throw new ConflictError("Harness LLM operation requires an agent step");
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0) {
    throw new ConflictError("Harness operation ordinal must be a non-negative integer");
  }
  if (!Number.isInteger(input.turn) || !Number.isInteger(input.maxTurns) ||
      input.turn < 1 || input.maxTurns < 1 || input.turn > input.maxTurns) {
    throw new ConflictError("Harness operation exceeds its bounded turn policy");
  }
  return withTransaction(database, async (transaction) => {
    const fence = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const fenced = fence.rows[0];
    if (
      !fenced || fenced.lifecycle !== "OPEN" || !allowsClaimedWork(fenced.control) ||
      !fenced.deadline_valid || fenced.step_status !== "RUNNING" ||
      fenced.lease_owner !== operation.workerId || fenced.lease_epoch !== operation.leaseEpoch ||
      !fenced.lease_valid || fenced.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Harness operation rejected by lease fencing");
    }

    const hashVersion: 1 | 2 = input.journalKey === undefined ? 1 : 2;
    const requestHash = harnessLlmRequestHash(input, hashVersion)!;
    const proposedId = randomUUID();
    await transaction.query(
      `INSERT INTO harness_operations
         (id, run_id, step_id, ordinal, kind, turn, max_turns, status, request_hash,
          request_hash_version)
       VALUES ($1, $2, $3, $4, 'LLM', $5, $6, 'PENDING', $7, $8)
       ON CONFLICT (step_id, ordinal) DO NOTHING`,
      [
        proposedId,
        operation.runId,
        operation.operationId,
        input.ordinal,
        input.turn,
        input.maxTurns,
        requestHash,
        hashVersion,
      ],
    );
    const existing = await transaction.query<{
      id: string;
      kind: string;
      turn: number;
      max_turns: number;
      request_hash: string;
      request_hash_version: number;
      status: string;
      output_json: Record<string, unknown> | null;
      continuation_state_json: Record<string, unknown> | null;
      cache_lookup: HarnessCacheLookup | null;
    }>(
      `SELECT id, kind, turn, max_turns, request_hash, request_hash_version, status,
         output_json, continuation_state_json, cache_lookup
       FROM harness_operations WHERE step_id = $1 AND ordinal = $2 FOR UPDATE`,
      [operation.operationId, input.ordinal],
    );
    const logical = existing.rows[0]!;
    // Compare against the hash version the row was written with, so rows created
    // before migration 0014 (v1) still replay; a mismatch never replays.
    const storedVersion: 1 | 2 = logical.request_hash_version === 2 ? 2 : 1;
    if (
      logical.kind !== "LLM" || logical.turn !== input.turn ||
      logical.max_turns !== input.maxTurns ||
      logical.request_hash !== harnessLlmRequestHash(input, storedVersion)
    ) {
      throw new ConflictError("Harness operation identity is bound to different request data");
    }
    if (logical.status === "SUCCEEDED") {
      if (!logical.output_json) throw new ConflictError("Completed harness operation has no output");
      // A row that was itself answered from the cache has no provider call of its own,
      // so replaying it records nothing new (its saving was counted at the cache hit).
      const savedUsage = await recordHarnessReplay(transaction, operation, logical.id, logical.id, "JOURNAL");
      return {
        replayed: true,
        harnessOperationId: logical.id,
        output: logical.output_json,
        continuationState: logical.continuation_state_json,
        savedUsage,
        cacheHit: null,
      };
    }

    // Response cache (brief §2.2): decided once per logical operation, before its first
    // provider call, inside the same fenced transaction. Only v2 hashes participate,
    // because only they bind provider, tools, and sampling parameters.
    let cacheLookup: HarnessCacheLookup | null = logical.cache_lookup;
    if (cacheLookup === null && storedVersion === 2) {
      const scope = await workflowCacheScope(transaction, operation.runId);
      if (scope === "off") {
        cacheLookup = "OFF";
      } else {
        const cached = await findCachedLlmResponse(transaction, {
          requestHash: logical.request_hash,
          excludeId: logical.id,
          runId: operation.runId,
          scope,
        });
        if (cached) {
          await transaction.query(
            `UPDATE harness_operations SET status = 'SUCCEEDED', output_json = $1::jsonb,
               continuation_state_json = $2::jsonb, completed_at = now(), cache_lookup = 'HIT'
             WHERE id = $3`,
            [
              JSON.stringify(cached.output_json),
              cached.continuation_state_json === null ? null : JSON.stringify(cached.continuation_state_json),
              logical.id,
            ],
          );
          const hitScope = cached.run_id === operation.runId ? "run" : "version";
          const savedUsage = await recordHarnessReplay(
            transaction, operation, logical.id, cached.id, hitScope === "run" ? "CACHE_RUN" : "CACHE_VERSION",
          );
          return {
            replayed: true,
            harnessOperationId: logical.id,
            output: cached.output_json,
            continuationState: cached.continuation_state_json,
            savedUsage,
            cacheHit: { scope: hitScope, sourceHarnessOperationId: cached.id },
          };
        }
        cacheLookup = "MISS";
      }
      await transaction.query("UPDATE harness_operations SET cache_lookup = $1 WHERE id = $2", [cacheLookup, logical.id]);
    }

    const duplicateAttempt = await transaction.query(
      `SELECT 1 FROM provider_calls
       WHERE harness_operation_id = $1 AND attempt_id = $2 LIMIT 1`,
      [logical.id, operation.attemptId],
    );
    if (duplicateAttempt.rowCount !== 0) {
      throw new ConflictError("This attempt already started the provider call");
    }
    const unresolvedCalls = await transaction.query<{
      id: string;
      attempt_id: string;
      provider: string;
      requested_model: string;
    }>(
      `SELECT id, attempt_id, provider, requested_model FROM provider_calls
       WHERE harness_operation_id = $1 AND status = 'IN_FLIGHT' FOR UPDATE`,
      [logical.id],
    );
    await transaction.query(
      `UPDATE provider_calls SET status = 'UNKNOWN', finished_at = now(),
         error_json = '{"code":"PROVIDER_RESPONSE_LOST"}'::jsonb
       WHERE harness_operation_id = $1 AND status = 'IN_FLIGHT'`,
      [logical.id],
    );
    for (const unresolved of unresolvedCalls.rows) {
      await transaction.query(
        `INSERT INTO usage_records
           (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
            provenance, raw_usage_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'unknown',
           '{"unknownDueTo":"PROVIDER_RESPONSE_LOST"}'::jsonb)
         ON CONFLICT (provider_call_id) DO NOTHING`,
        [
          randomUUID(), operation.runId, operation.operationId, unresolved.attempt_id,
          unresolved.id, unresolved.provider, unresolved.requested_model,
        ],
      );
      // journal_orphaned: the response never reached the journal, so the call is re-issued below.
      const sequence = await nextEventSequence(transaction, operation.runId);
      await transaction.query(
        `INSERT INTO audit_events
           (id, run_id, sequence, step_id, attempt_id, type, payload_json)
         VALUES ($1, $2, $3, $4, $5, 'LLM_JOURNAL_ORPHANED', $6::jsonb)`,
        [
          randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId,
          JSON.stringify({
            harnessOperationId: logical.id,
            orphanedProviderCallId: unresolved.id,
            orphanedAttemptId: unresolved.attempt_id,
          }),
        ],
      );
    }
    const callCount = await transaction.query<{ next_call: number }>(
      `SELECT COALESCE(MAX(call_no), 0)::integer + 1 AS next_call
       FROM provider_calls WHERE harness_operation_id = $1`,
      [logical.id],
    );
    const providerCallId = randomUUID();
    await transaction.query(
      `INSERT INTO provider_calls
         (id, harness_operation_id, step_id, attempt_id, call_no, provider,
          adapter_version, requested_model, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'IN_FLIGHT')`,
      [
        providerCallId,
        logical.id,
        operation.operationId,
        operation.attemptId,
        callCount.rows[0]?.next_call ?? 1,
        input.provider,
        input.adapterVersion,
        input.model,
      ],
    );
    await transaction.query(
      "UPDATE harness_operations SET status = 'RUNNING' WHERE id = $1",
      [logical.id],
    );
    return {
      replayed: false,
      harnessOperationId: logical.id,
      providerCallId,
      logicalOperationId: logical.id,
      orphanedCalls: unresolvedCalls.rows.length,
      cacheLookup,
    };
  });
}

/** The run's workflow-version cache scope; absent in the definition means "run". */
async function workflowCacheScope(transaction: Transaction, runId: string): Promise<"run" | "version" | "off"> {
  const result = await transaction.query<{ scope: string | null }>(
    `SELECT wv.definition_json->>'cacheScope' AS scope
     FROM workflow_runs wr JOIN workflow_versions wv ON wv.id = wr.workflow_version_id
     WHERE wr.id = $1`,
    [runId],
  );
  const scope = result.rows[0]?.scope;
  return scope === "version" || scope === "off" ? scope : "run";
}

/**
 * Newest accepted LLM response for an identical v2 request: within the run, or (for
 * "version") within any run of the same immutable workflow version, preferring the
 * same run. Only operations whose own provider call was accepted can be a source, so
 * every cached response traces back to one real, billed provider call.
 */
async function findCachedLlmResponse(
  transaction: Transaction,
  input: { requestHash: string; excludeId: string; runId: string; scope: "run" | "version" },
) {
  const result = await transaction.query<{
    id: string;
    run_id: string;
    output_json: Record<string, unknown>;
    continuation_state_json: Record<string, unknown> | null;
  }>(
    `SELECT ho.id, ho.run_id, ho.output_json, ho.continuation_state_json
     FROM harness_operations ho
     JOIN workflow_runs wr ON wr.id = ho.run_id
     WHERE ho.kind = 'LLM' AND ho.status = 'SUCCEEDED' AND ho.request_hash_version = 2
       AND ho.request_hash = $1 AND ho.id <> $2 AND ho.output_json IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM provider_calls pc
         WHERE pc.harness_operation_id = ho.id AND pc.status = 'SUCCEEDED' AND pc.accepted
       )
       AND (
         ho.run_id = $3
         OR ($4 = 'version' AND wr.workflow_version_id =
               (SELECT workflow_version_id FROM workflow_runs WHERE id = $3))
       )
     ORDER BY (ho.run_id = $3) DESC, ho.completed_at DESC, ho.id
     LIMIT 1`,
    [input.requestHash, input.excludeId, input.runId, input.scope],
  );
  return result.rows[0] ?? null;
}

type HarnessReplaySource = "JOURNAL" | "CACHE_RUN" | "CACHE_VERSION";

/**
 * Records that this attempt reused an accepted response instead of calling the
 * provider: a journal replay of the same logical operation, or a cache hit on an
 * identical earlier request (`sourceOperationId`). Saved tokens are copied from the
 * source call's billed usage record, provenance included; usage_records is never
 * written for a reuse.
 */
async function recordHarnessReplay(
  transaction: Transaction,
  operation: ClaimedOperation,
  harnessOperationId: string,
  sourceOperationId: string,
  source: HarnessReplaySource,
): Promise<HarnessReplaySavedUsage | null> {
  const sourceCall = await transaction.query<{
    provider_call_id: string;
    provider: string;
    model: string;
    provenance: "reported" | "estimated" | "unknown" | null;
    input_tokens: number | null;
    output_tokens: number | null;
    cached_input_tokens: number | null;
    reasoning_tokens: number | null;
    total_tokens: number | null;
  }>(
    `SELECT pc.id AS provider_call_id, pc.provider,
       COALESCE(ur.model, pc.resolved_model, pc.requested_model) AS model,
       ur.provenance, ur.input_tokens, ur.output_tokens, ur.cached_input_tokens,
       ur.reasoning_tokens, ur.total_tokens
     FROM provider_calls pc
     LEFT JOIN usage_records ur ON ur.provider_call_id = pc.id
     WHERE pc.harness_operation_id = $1 AND pc.status = 'SUCCEEDED' AND pc.accepted
     ORDER BY pc.call_no DESC LIMIT 1`,
    [sourceOperationId],
  );
  const row = sourceCall.rows[0];
  if (!row) return null;
  const savedUsage: HarnessReplaySavedUsage = {
    sourceProviderCallId: row.provider_call_id,
    provenance: row.provenance ?? "unknown",
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cachedInputTokens: row.cached_input_tokens,
    reasoningTokens: row.reasoning_tokens,
    totalTokens: row.total_tokens,
  };
  const inserted = await transaction.query(
    `INSERT INTO harness_replays
       (id, run_id, step_id, attempt_id, harness_operation_id, source_provider_call_id,
        provider, model, provenance, saved_input_tokens, saved_output_tokens,
        saved_cached_input_tokens, saved_reasoning_tokens, saved_total_tokens,
        source, source_harness_operation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (harness_operation_id, attempt_id) DO NOTHING`,
    [
      randomUUID(), operation.runId, operation.operationId, operation.attemptId,
      harnessOperationId, row.provider_call_id, row.provider, row.model,
      savedUsage.provenance, savedUsage.inputTokens, savedUsage.outputTokens,
      savedUsage.cachedInputTokens, savedUsage.reasoningTokens, savedUsage.totalTokens,
      source, source === "JOURNAL" ? null : sourceOperationId,
    ],
  );
  if (inserted.rowCount === 1) {
    const sequence = await nextEventSequence(transaction, operation.runId);
    await transaction.query(
      `INSERT INTO audit_events
         (id, run_id, sequence, step_id, attempt_id, type, payload_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        randomUUID(), operation.runId, sequence, operation.operationId, operation.attemptId,
        source === "JOURNAL" ? "LLM_JOURNAL_REPLAYED" : "LLM_CACHE_HIT",
        JSON.stringify({
          harnessOperationId,
          ...(source === "JOURNAL" ? {} : { source, sourceHarnessOperationId: sourceOperationId }),
          ...savedUsage,
        }),
      ],
    );
  }
  return savedUsage;
}

export interface CompleteHarnessLlmInput {
  output: Record<string, unknown>;
  continuationState: Record<string, unknown> | null;
  providerRequestId: string | null;
  resolvedModel: string;
  finishReason: string;
  usage: {
    provenance: "reported" | "estimated" | "unknown";
    inputTokens: number | null;
    outputTokens: number | null;
    cachedInputTokens: number | null;
    reasoningTokens: number | null;
    /** Provider-reported total, verbatim; absent or null when not reported. */
    totalTokens?: number | null;
    raw: Record<string, unknown>;
  };
}

/** Commits response, opaque continuation state, and usage under the active lease. */
export async function completeHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  input: CompleteHarnessLlmInput,
) {
  return withTransaction(database, async (transaction) => {
    const locked = await transaction.query<{
      harness_operation_id: string;
      provider: string;
      requested_model: string;
      call_status: string;
      operation_status: string;
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT pc.harness_operation_id, pc.provider, pc.requested_model,
         pc.status AS call_status, ho.status AS operation_status,
         wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM provider_calls pc
       JOIN harness_operations ho ON ho.id = pc.harness_operation_id
       JOIN workflow_steps ws ON ws.id = pc.step_id
       JOIN workflow_runs wr ON wr.id = ws.run_id
       JOIN step_attempts sa ON sa.id = pc.attempt_id
       WHERE pc.id = $1 AND pc.attempt_id = $2 AND pc.step_id = $3
       FOR UPDATE OF pc, ho, wr, ws, sa`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = locked.rows[0];
    if (
      !row || row.call_status !== "IN_FLIGHT" || row.operation_status !== "RUNNING" ||
      row.lifecycle !== "OPEN" || !allowsClaimedWork(row.control) || !row.deadline_valid ||
      row.step_status !== "RUNNING" || row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch || !row.lease_valid ||
      row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Provider response rejected by lease fencing");
    }
    await transaction.query(
      `UPDATE provider_calls SET status = 'SUCCEEDED', provider_request_id = $1,
         resolved_model = $2, finish_reason = $3, accepted = true, finished_at = now()
       WHERE id = $4`,
      [input.providerRequestId, input.resolvedModel, input.finishReason, providerCallId],
    );
    await transaction.query(
      `UPDATE harness_operations SET status = 'SUCCEEDED', output_json = $1::jsonb,
         continuation_state_json = $2::jsonb, completed_at = now()
       WHERE id = $3`,
      [
        JSON.stringify(input.output),
        input.continuationState === null ? null : JSON.stringify(input.continuationState),
        row.harness_operation_id,
      ],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, input_tokens, output_tokens, cached_input_tokens,
          reasoning_tokens, total_tokens, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
      [
        randomUUID(),
        operation.runId,
        operation.operationId,
        operation.attemptId,
        providerCallId,
        row.provider,
        input.resolvedModel || row.requested_model,
        input.usage.provenance,
        input.usage.inputTokens,
        input.usage.outputTokens,
        input.usage.cachedInputTokens,
        input.usage.reasoningTokens,
        input.usage.totalTokens ?? null,
        JSON.stringify(input.usage.raw),
      ],
    );
    return { harnessOperationId: row.harness_operation_id, providerCallId };
  });
}

/** Records billable usage from a response that lost the lease without accepting its output. */
export async function recordUnacceptedHarnessLlmResponse(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  input: CompleteHarnessLlmInput,
) {
  return withTransaction(database, async (transaction) => {
    const result = await transaction.query<{
      provider: string;
      requested_model: string;
      status: string;
    }>(
      `SELECT provider, requested_model, status FROM provider_calls
       WHERE id = $1 AND attempt_id = $2 AND step_id = $3 FOR UPDATE`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = result.rows[0];
    if (!row || row.status !== "IN_FLIGHT") return { recorded: false };
    await transaction.query(
      `UPDATE provider_calls SET status = 'SUCCEEDED', provider_request_id = $1,
         resolved_model = $2, finish_reason = $3, accepted = false, finished_at = now()
       WHERE id = $4`,
      [input.providerRequestId, input.resolvedModel, input.finishReason, providerCallId],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, input_tokens, output_tokens, cached_input_tokens,
          reasoning_tokens, total_tokens, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
       ON CONFLICT (provider_call_id) DO NOTHING`,
      [
        randomUUID(), operation.runId, operation.operationId, operation.attemptId,
        providerCallId, row.provider, input.resolvedModel || row.requested_model,
        input.usage.provenance, input.usage.inputTokens, input.usage.outputTokens,
        input.usage.cachedInputTokens, input.usage.reasoningTokens,
        input.usage.totalTokens ?? null, JSON.stringify(input.usage.raw),
      ],
    );
    return { recorded: true };
  });
}

export async function failHarnessLlmOperation(
  database: Database,
  operation: ClaimedOperation,
  providerCallId: string,
  failure: { code: string; message: string; outcomeUnknown: boolean },
) {
  return withTransaction(database, async (transaction) => {
    const result = await transaction.query<{
      harness_operation_id: string;
      provider: string;
      requested_model: string;
      status: string;
    }>(
      `SELECT harness_operation_id, provider, requested_model, status
       FROM provider_calls
       WHERE id = $1 AND attempt_id = $2 AND step_id = $3
       FOR UPDATE`,
      [providerCallId, operation.attemptId, operation.operationId],
    );
    const row = result.rows[0];
    if (!row || row.status !== "IN_FLIGHT") {
      throw new ConflictError("Provider failure is no longer authoritative");
    }
    const status = failure.outcomeUnknown ? "UNKNOWN" : "FAILED";
    await transaction.query(
      `UPDATE provider_calls SET status = $1, error_json = $2::jsonb, finished_at = now()
       WHERE id = $3`,
      [status, JSON.stringify({ code: failure.code, message: failure.message.slice(0, 1_000) }), providerCallId],
    );
    await transaction.query(
      `UPDATE harness_operations ho SET status = 'PENDING'
       WHERE ho.id = $1 AND ho.status = 'RUNNING'
         AND NOT EXISTS (
           SELECT 1 FROM provider_calls pc
           WHERE pc.harness_operation_id = ho.id AND pc.id <> $2
             AND pc.status IN ('IN_FLIGHT', 'SUCCEEDED')
         )`,
      [row.harness_operation_id, providerCallId],
    );
    await transaction.query(
      `INSERT INTO usage_records
         (id, run_id, step_id, attempt_id, provider_call_id, provider, model,
          provenance, raw_usage_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'unknown', $8::jsonb)`,
      [
        randomUUID(), operation.runId, operation.operationId, operation.attemptId,
        providerCallId, row.provider, row.requested_model,
        JSON.stringify({ unknownDueTo: failure.code }),
      ],
    );
    return { providerCallId, status };
  });
}

export interface BeginHarnessToolInput {
  ordinal: number;
  turn: number;
  maxTurns: number;
  request: Record<string, unknown>;
}

export type BegunHarnessToolOperation =
  | { replayed: true; harnessOperationId: string; output: Record<string, unknown> }
  | { replayed: false; harnessOperationId: string; logicalOperationId: string };

export async function beginHarnessToolOperation(
  database: Database,
  operation: ClaimedOperation,
  input: BeginHarnessToolInput,
): Promise<BegunHarnessToolOperation> {
  if (operation.kind !== "AGENT") throw new ConflictError("Harness tool operation requires an agent step");
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0 ||
      !Number.isInteger(input.turn) || !Number.isInteger(input.maxTurns) ||
      input.turn < 1 || input.maxTurns < 1 || input.turn > input.maxTurns) {
    throw new ConflictError("Invalid bounded harness tool operation identity");
  }
  return withTransaction(database, async (transaction) => {
    const fence = await transaction.query<{
      lifecycle: string;
      control: string;
      deadline_valid: boolean;
      step_status: string;
      lease_owner: string | null;
      lease_epoch: number;
      lease_valid: boolean;
      attempt_status: string;
    }>(
      `SELECT wr.lifecycle, wr.control, (wr.deadline_at > now()) AS deadline_valid,
         ws.status AS step_status, ws.lease_owner, ws.lease_epoch,
         (ws.lease_expires_at > now()) AS lease_valid, sa.status AS attempt_status
       FROM workflow_runs wr
       JOIN workflow_steps ws ON ws.run_id = wr.id
       JOIN step_attempts sa ON sa.step_id = ws.id
       WHERE wr.id = $1 AND ws.id = $2 AND sa.id = $3
       FOR UPDATE OF wr, ws, sa`,
      [operation.runId, operation.operationId, operation.attemptId],
    );
    const row = fence.rows[0];
    if (
      !row || row.lifecycle !== "OPEN" || !allowsClaimedWork(row.control) || !row.deadline_valid ||
      row.step_status !== "RUNNING" || row.lease_owner !== operation.workerId ||
      row.lease_epoch !== operation.leaseEpoch || !row.lease_valid || row.attempt_status !== "RUNNING"
    ) {
      throw new ConflictError("Harness tool operation rejected by lease fencing");
    }
    const requestHash = hash(input.request);
    const proposedId = randomUUID();
    await transaction.query(
      `INSERT INTO harness_operations
         (id, run_id, step_id, ordinal, kind, turn, max_turns, status, request_hash)
       VALUES ($1, $2, $3, $4, 'TOOL', $5, $6, 'PENDING', $7)
       ON CONFLICT (step_id, ordinal) DO NOTHING`,
      [proposedId, operation.runId, operation.operationId, input.ordinal, input.turn, input.maxTurns, requestHash],
    );
    const found = await transaction.query<{
      id: string;
      kind: string;
      turn: number;
      max_turns: number;
      request_hash: string;
      status: string;
      output_json: Record<string, unknown> | null;
    }>(
      `SELECT id, kind, turn, max_turns, request_hash, status, output_json
       FROM harness_operations WHERE step_id = $1 AND ordinal = $2 FOR UPDATE`,
      [operation.operationId, input.ordinal],
    );
    const logical = found.rows[0]!;
    if (
      logical.kind !== "TOOL" || logical.turn !== input.turn ||
      logical.max_turns !== input.maxTurns || logical.request_hash !== requestHash
    ) {
      throw new ConflictError("Harness tool identity is bound to different request data");
    }
    if (logical.status === "SUCCEEDED") {
      if (!logical.output_json) throw new ConflictError("Completed harness tool operation has no output");
      return { replayed: true, harnessOperationId: logical.id, output: logical.output_json };
    }
    await transaction.query(
      "UPDATE harness_operations SET status = 'RUNNING' WHERE id = $1",
      [logical.id],
    );
    return { replayed: false, harnessOperationId: logical.id, logicalOperationId: logical.id };
  });
}

export async function completeHarnessToolOperation(
  database: Database,
  operation: ClaimedOperation,
  harnessOperationId: string,
  output: Record<string, unknown>,
) {
  return withTransaction(database, async (transaction) => {
    const updated = await transaction.query(
      `UPDATE harness_operations ho SET status = 'SUCCEEDED', output_json = $1::jsonb,
         completed_at = now()
       FROM workflow_steps ws, workflow_runs wr, step_attempts sa
       WHERE ho.id = $2 AND ho.step_id = $3 AND ho.kind = 'TOOL' AND ho.status = 'RUNNING'
         AND ws.id = ho.step_id AND wr.id = ws.run_id AND sa.id = $4 AND sa.step_id = ws.id
         AND wr.lifecycle = 'OPEN' AND wr.control IN ('RUN', 'PAUSE_REQUESTED') AND wr.deadline_at > now()
         AND ws.status = 'RUNNING' AND ws.lease_owner = $5 AND ws.lease_epoch = $6
         AND ws.lease_expires_at > now() AND sa.status = 'RUNNING'`,
      [
        JSON.stringify(output), harnessOperationId, operation.operationId, operation.attemptId,
        operation.workerId, operation.leaseEpoch,
      ],
    );
    if (updated.rowCount !== 1) throw new ConflictError("Harness tool result rejected by lease fencing");
    return { harnessOperationId };
  });
}

export async function getRunHarnessOperations(database: Queryable, tenant: TenantScope, runId: string) {
  await assertRunOwned(database, tenant, runId);
  const result = await database.query(
    `SELECT ho.id, ho.step_id AS "stepId", ho.ordinal, ho.kind, ho.turn,
       ho.max_turns AS "maxTurns", ho.status, ho.output_json AS output,
       ho.continuation_state_json AS "continuationState", ho.created_at AS "createdAt",
       ho.completed_at AS "completedAt",
       COALESCE(jsonb_agg(jsonb_build_object(
         'id', pc.id, 'attemptId', pc.attempt_id, 'callNo', pc.call_no,
         'provider', pc.provider, 'adapterVersion', pc.adapter_version,
         'requestedModel', pc.requested_model, 'resolvedModel', pc.resolved_model,
         'status', pc.status, 'accepted', pc.accepted,
         'providerRequestId', pc.provider_request_id,
         'finishReason', pc.finish_reason, 'startedAt', pc.started_at,
         'finishedAt', pc.finished_at
       ) ORDER BY pc.call_no) FILTER (WHERE pc.id IS NOT NULL), '[]'::jsonb) AS calls
     FROM harness_operations ho
     JOIN workflow_steps ws ON ws.id = ho.step_id
     LEFT JOIN provider_calls pc ON pc.harness_operation_id = ho.id
     WHERE ho.run_id = $1
     GROUP BY ho.id, ws.position
     ORDER BY ws.position, ho.ordinal`,
    [runId],
  );
  return result.rows;
}
