/**
 * Race-safe tokens-per-minute pacer for live campaigns. Every provider call first reserves
 * its estimated tokens in `evaluation_token_reservations` while holding a campaign-scoped
 * PostgreSQL advisory lock, so concurrent processes (API worker, baselines, duplicate
 * triggers) can never jointly admit more than the limit within a sliding 60 s window.
 * After the call the reservation is settled with the provider-reported tokens.
 *
 * Reservations only pace calls; they are never reported as usage.
 */
import { setTimeout as delay } from "node:timers/promises";
import { withTransaction, type Database } from "@agentflow/db";

export const pacingWindowMs = 60_000;

export interface WindowEntry {
  /** Settled (provider-reported) tokens, or the reservation while the call is in flight. */
  tokens: number;
  atMs: number;
}

export interface PacingDecision {
  admit: boolean;
  /** How long to wait before asking again (0 when admitted). */
  waitMs: number;
  /** Tokens counted in the window when deciding. */
  usedTokens: number;
  /** The estimate alone exceeds the limit: admitted only into an empty window. */
  oversize: boolean;
}

/**
 * Admit when the window's tokens plus the estimate fit the limit. Otherwise wait until enough
 * of the oldest entries leave the window. A single request larger than the limit is admitted
 * only into an empty window, so it cannot overlap anything else.
 */
export function pacingDecision(window: readonly WindowEntry[], estimate: number, limit: number,
  nowMs: number, windowMs = pacingWindowMs): PacingDecision {
  const live = window.filter((entry) => entry.atMs > nowMs - windowMs).sort((a, b) => a.atMs - b.atMs);
  const usedTokens = live.reduce((sum, entry) => sum + entry.tokens, 0);
  const oversize = estimate > limit;
  if (usedTokens + estimate <= limit || live.length === 0) return { admit: true, waitMs: 0, usedTokens, oversize };
  let freed = 0;
  for (const entry of live) {
    freed += entry.tokens;
    const remaining = usedTokens - freed;
    if ((!oversize && remaining + estimate <= limit) || (oversize && remaining === 0)) {
      return { admit: false, waitMs: Math.max(1, entry.atMs + windowMs - nowMs + 25), usedTokens, oversize };
    }
  }
  const last = live.at(-1)!;
  return { admit: false, waitMs: Math.max(1, last.atMs + windowMs - nowMs + 25), usedTokens, oversize };
}

export interface Reservation {
  id: string;
  /** Total time spent waiting for the window; excluded from latency metrics. */
  waitedMs: number;
  oversize: boolean;
}

/** Blocks until the call fits the campaign's window, then records the reservation. */
export async function reserveTokens(db: Database, input: {
  campaign: string; opKey: string; estimate: number; limit: number;
  /** Sliding window length; tests shorten it. */
  windowMs?: number;
}): Promise<Reservation> {
  const windowMs = input.windowMs ?? pacingWindowMs;
  let waitedMs = 0;
  for (;;) {
    const decision = await withTransaction(db, async (transaction) => {
      await transaction.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`token-pacer:${input.campaign}`]);
      const rows = await transaction.query<{ tokens: number; at_ms: string; now_ms: string }>(
        `SELECT COALESCE(actual_tokens, reserved_tokens) AS tokens,
           (extract(epoch FROM created_at) * 1000)::bigint AS at_ms,
           (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms
         FROM evaluation_token_reservations
         WHERE campaign = $1 AND created_at > clock_timestamp() - ($2 * interval '1 millisecond')`,
        [input.campaign, windowMs]);
      const now = rows.rows[0] ? Number(rows.rows[0].now_ms)
        : Number((await transaction.query<{ now_ms: string }>(
          "SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now_ms")).rows[0]!.now_ms);
      const result = pacingDecision(rows.rows.map((row) => ({ tokens: Number(row.tokens), atMs: Number(row.at_ms) })),
        input.estimate, input.limit, now, windowMs);
      if (!result.admit) return { ...result, id: null };
      const inserted = await transaction.query<{ id: string }>(
        `INSERT INTO evaluation_token_reservations(campaign, op_key, reserved_tokens) VALUES ($1, $2, $3) RETURNING id`,
        [input.campaign, input.opKey, input.estimate]);
      return { ...result, id: inserted.rows[0]!.id };
    });
    if (decision.id !== null) return { id: decision.id, waitedMs, oversize: decision.oversize };
    await delay(decision.waitMs);
    waitedMs += decision.waitMs;
  }
}

/** Replaces the estimate with what the provider reported (0 for an unbilled error). */
export async function settleReservation(db: Database, id: string, actualTokens: number, actualInputTokens: number | null = null): Promise<void> {
  await db.query("UPDATE evaluation_token_reservations SET actual_tokens = $2, actual_input_tokens = $3 WHERE id = $1",
    [id, actualTokens, actualInputTokens]);
}

/**
 * The tokens to reserve for a call, the way the provider admits it: prompt tokens plus the
 * maximum output the request allows (Groq counts "requested" this way against its TPM
 * limit). The prompt is the last measured prompt of the same call in this campaign, else a
 * conservative bound from the request size (about 3 characters per token). Planning only.
 */
export async function estimateCallTokens(db: Database, input: {
  campaign: string; opKey: string; requestChars: number; maxOutputTokens: number;
}): Promise<number> {
  const last = await db.query<{ actual_input_tokens: number }>(
    `SELECT actual_input_tokens FROM evaluation_token_reservations
     WHERE campaign = $1 AND op_key = $2 AND actual_input_tokens > 0 ORDER BY id DESC LIMIT 1`,
    [input.campaign, input.opKey]);
  return requestedTokens(last.rows[0]?.actual_input_tokens ?? null, input.requestChars, input.maxOutputTokens);
}

/** Prompt (measured, else chars/3) plus the output cap: what a provider counts as requested. */
export function requestedTokens(measuredPromptTokens: number | null, requestChars: number, maxOutputTokens: number): number {
  return (measuredPromptTokens ?? Math.ceil(requestChars / 3)) + maxOutputTokens;
}
