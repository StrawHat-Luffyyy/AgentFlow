// Pure helpers behind the step data view and the report viewer (no React, unit-tested).
import type { JsonValue } from "../api.js";

export type JsonObject = { [key: string]: JsonValue };
export const isObject = (value: JsonValue | null | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const idPattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{20,}|sha256:[0-9a-f]+)$/i;

/** UUIDs, hex hashes and long *Id / *Key / *Hash / *Token values: shown truncated in the middle. */
export function isIdLike(key: string, value: string): boolean {
  if (/\s/.test(value)) return false;
  return idPattern.test(value) || (/(id|key|hash|token)$/i.test(key) && value.length > 20);
}

/** "dc0dfb3c-…-87f76fb28" → "dc0dfb3c…87f76fb28"; short values are returned unchanged. */
export function middleTruncate(value: string, head = 8, tail = 9): string {
  return value.length <= head + tail + 3 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

const positiveStatus = /^(accepted|succeeded|success|completed|complete|ok|approved|published|committed|active)$/i;
const negativeStatus = /^(failed|failure|rejected|error|denied|cancelled|canceled|unknown|timeout|timed_out)$/i;

export function isStatusKey(key: string, value: string): boolean {
  return /(status|state|outcome|result)$/i.test(key) && /^[A-Za-z_]{2,32}$/.test(value);
}

export function valueTone(value: string): "positive" | "negative" | "neutral" {
  return positiveStatus.test(value) ? "positive" : negativeStatus.test(value) ? "negative" : "neutral";
}

/** camelCase / snake_case key → "Sentence case". */
export function labelFor(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

export interface EffectReceipt { status: string | null; receiverId: string | null; replayed: boolean | null; reconciled: boolean }

/** Side-effect output: `{ published, receiverId, receipt: { status, … }, receiverReplayed }` (or reconciled). */
export function effectReceiptOf(value: JsonValue | null | undefined): EffectReceipt | null {
  if (!isObject(value)) return null;
  const receipt = isObject(value.receipt) ? value.receipt : null;
  if (!receipt && typeof value.receiverId !== "string") return null;
  const receiverId = typeof value.receiverId === "string" ? value.receiverId : typeof receipt?.receiverId === "string" ? receipt.receiverId : null;
  return {
    status: typeof receipt?.status === "string" ? receipt.status : null,
    receiverId,
    replayed: typeof value.receiverReplayed === "boolean" ? value.receiverReplayed : null,
    reconciled: value.reconciled === true,
  };
}

/** Drops a leading `# Title` line when it repeats the title the viewer already shows. */
export function withoutLeadingTitle(content: string, title: string | undefined): string {
  if (!title) return content;
  const match = /^\s*#\s+(.+?)[ \t]*(?:\r?\n|$)/.exec(content);
  return match && match[1]!.trim() === title.trim() ? content.slice(match[0].length).replace(/^\s+/, "") : content;
}

export interface JsonToken { text: string; kind: "key" | "string" | "number" | "literal" | "punct" | null }

const tokenPattern = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],])/g;

/** Splits pretty-printed JSON into highlightable tokens; concatenated texts equal the input. */
export function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  let last = 0;
  for (const match of text.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ text: text.slice(last, index), kind: null });
    const [whole, string, colon, literal, number] = match;
    if (string) {
      tokens.push({ text: string, kind: colon ? "key" : "string" });
      if (colon) tokens.push({ text: colon, kind: null });
    } else {
      tokens.push({ text: whole, kind: literal ? "literal" : number ? "number" : "punct" });
    }
    last = index + whole.length;
  }
  if (last < text.length) tokens.push({ text: text.slice(last), kind: null });
  return tokens;
}
