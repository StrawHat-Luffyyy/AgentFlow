import { cn } from "@agentflow/ui";
import { Check, ChevronRight, Copy, ReceiptText } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { JsonValue } from "../api.js";
import {
  effectReceiptOf, isIdLike, isObject, isStatusKey, labelFor, middleTruncate, tokenizeJson, valueTone, type JsonObject,
} from "../lib/structured.js";
import { CopyButton, Tooltip } from "../design/index.js";

/* ------------------------------------------------------------------ Values */
/** Middle-truncated identifier: full value in a tooltip, copied on click. Never widens its container. */
export function TruncatedId({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Tooltip content={<span className="break-all font-mono text-[11px]">{value}</span>}>
      <button
        type="button"
        aria-label={`Copy ${value}`}
        className="group inline-flex max-w-full min-w-0 items-center gap-1 rounded-md px-1 -mx-1 font-mono text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1_500);
          });
        }}
      >
        <span className="truncate">{middleTruncate(value)}</span>
        {copied
          ? <Check size={12} aria-hidden="true" className="shrink-0" />
          : <Copy size={12} aria-hidden="true" className="shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100" />}
      </button>
    </Tooltip>
  );
}

/** Small badge. `positive` is the one green tone (accepted, true); `negative` uses the destructive token. */
export function ValueBadge({ tone = "neutral", children }: { tone?: "positive" | "negative" | "neutral"; children: ReactNode }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 items-center gap-1 rounded-md border px-1.5 font-mono text-[11px] font-medium leading-none whitespace-nowrap",
        tone === "positive" && "border-emerald-600/30 bg-emerald-600/10 text-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-400/10 dark:text-emerald-300",
        tone === "negative" && "border-destructive/40 bg-destructive/10 text-destructive",
        tone === "neutral" && "border-border bg-muted/60 text-subtle-foreground",
      )}
    >
      {tone !== "neutral" && <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

function LongText({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  if (value.length <= 280) return <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</span>;
  return (
    <span className="flex flex-col items-start gap-1">
      <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{open ? value : `${value.slice(0, 280)}…`}</span>
      <button type="button" className="text-xs text-muted-foreground underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setOpen(!open)}>
        {open ? "Show less" : `Show all ${value.length.toLocaleString()} characters`}
      </button>
    </span>
  );
}

function Scalar({ name, value }: { name: string; value: JsonValue }) {
  if (value === null) return <span className="text-muted-foreground">—</span>;
  if (typeof value === "boolean") return <ValueBadge tone={value ? "positive" : "neutral"}>{String(value)}</ValueBadge>;
  if (typeof value === "number") return <span className="font-mono text-xs tabular">{value.toLocaleString()}</span>;
  if (typeof value === "string") {
    if (value === "") return <span className="text-muted-foreground">empty</span>;
    if (isStatusKey(name, value)) return <ValueBadge tone={valueTone(value)}>{value}</ValueBadge>;
    if (isIdLike(name, value)) return <TruncatedId value={value} />;
    return <LongText value={value} />;
  }
  return null;
}

/* ------------------------------------------------------------------- Tree */
function summaryOf(value: JsonValue): string {
  if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
  if (isObject(value)) return `${Object.keys(value).length} field${Object.keys(value).length === 1 ? "" : "s"}`;
  return "";
}

function Row({ name, value, depth }: { name: string; value: JsonValue; depth: number }) {
  const nested = Array.isArray(value) ? value.some((item) => typeof item === "object" && item !== null) || value.length > 8 : isObject(value);
  if (nested && (Array.isArray(value) ? value.length > 0 : Object.keys(value as JsonObject).length > 0)) {
    return (
      <details className="group/row border-t border-border first:border-t-0" open={depth === 0 && Object.keys(value as object).length <= 4}>
        <summary className="flex cursor-pointer list-none items-center gap-1.5 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-muted-foreground transition-transform group-open/row:rotate-90" />
          <span className="font-medium text-foreground" title={name}>{labelFor(name)}</span>
          <span className="text-muted-foreground">{summaryOf(value)}</span>
        </summary>
        <div className="mb-2 ml-[7px] border-l border-border pl-3">
          <Fields value={value} depth={depth + 1} />
        </div>
      </details>
    );
  }
  return (
    <div className="grid grid-cols-[minmax(6rem,34%)_minmax(0,1fr)] items-baseline gap-3 border-t border-border py-2 first:border-t-0">
      <dt className="min-w-0 truncate text-xs text-muted-foreground" title={name}>{labelFor(name)}</dt>
      <dd className="m-0 min-w-0 text-[13px]">
        {Array.isArray(value)
          ? value.length === 0
            ? <span className="text-muted-foreground">none</span>
            : <span className="flex flex-wrap gap-1">{value.map((item, index) => <span key={index} className="max-w-full"><Scalar name={name} value={item} /></span>)}</span>
          : isObject(value) ? <span className="text-muted-foreground">empty</span> : <Scalar name={name} value={value} />}
      </dd>
    </div>
  );
}

function Fields({ value, depth }: { value: JsonValue; depth: number }) {
  const entries: Array<[string, JsonValue]> = Array.isArray(value)
    ? value.map((item, index) => [`Item ${index + 1}`, item])
    : isObject(value) ? Object.entries(value) : [];
  return <dl className="m-0 flex flex-col">{entries.map(([key, item]) => <Row key={key} name={key} value={item} depth={depth} />)}</dl>;
}

/* ----------------------------------------------------------------- Receipt */
export function EffectReceiptCard({ value }: { value: JsonValue | null }) {
  const receipt = effectReceiptOf(value);
  if (!receipt) return null;
  return (
    <section className="effect-receipt mb-4 rounded-xl border border-border-strong bg-muted/40 p-4" aria-label="Effect receipt">
      <header className="mb-3 flex items-center gap-2">
        <ReceiptText size={16} aria-hidden="true" className="text-muted-foreground" />
        <h3 className="text-[13px] font-medium">Effect receipt</h3>
        {receipt.status && <span className="ml-auto"><ValueBadge tone={valueTone(receipt.status)}>{receipt.status}</ValueBadge></span>}
      </header>
      <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-[13px]">
        <dt className="text-xs text-muted-foreground">Receiver id</dt>
        <dd className="m-0 min-w-0">{receipt.receiverId ? <TruncatedId value={receipt.receiverId} /> : "—"}</dd>
        <dt className="text-xs text-muted-foreground">Replayed</dt>
        <dd className="m-0 flex flex-wrap items-center gap-2">
          {receipt.replayed === null ? "—" : <ValueBadge tone="neutral">{receipt.replayed ? "yes" : "no"}</ValueBadge>}
          <span className="text-xs text-muted-foreground">
            {receipt.replayed ? "The receiver returned its stored result; no second effect." : receipt.replayed === false ? "First delivery to the receiver." : ""}
          </span>
        </dd>
        {receipt.reconciled && (
          <>
            <dt className="text-xs text-muted-foreground">Reconciled</dt>
            <dd className="m-0"><ValueBadge tone="neutral">operator</ValueBadge></dd>
          </>
        )}
      </dl>
    </section>
  );
}

/* --------------------------------------------------------------- JSON view */
const tokenClass = { key: "tok-key", string: "tok-string", number: "tok-number", literal: "tok-literal", punct: "tok-punct" } as const;

/** Pretty-printed JSON with light highlighting (same token colours as report code blocks). */
function highlightJson(text: string): ReactNode[] {
  return tokenizeJson(text).map((token, index) => token.kind ? <span key={index} className={tokenClass[token.kind]}>{token.text}</span> : token.text);
}

export function JsonView({ value }: { value: JsonValue }) {
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="relative rounded-xl border border-border bg-muted/50">
      <div className="absolute right-2 top-2"><CopyButton text={text} label="Copy JSON" /></div>
      <pre tabIndex={0} className="m-0 max-h-[560px] overflow-y-auto whitespace-pre-wrap p-4 pr-10 font-mono text-xs leading-relaxed [overflow-wrap:anywhere] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
        {highlightJson(text)}
      </pre>
    </div>
  );
}

/* ------------------------------------------------------------- Data view */
/** Structured summary of a step's input or output, with a JSON toggle. */
export function DataView({ value, empty, receipt = false }: { value: JsonValue | null | undefined; empty: string; receipt?: boolean }) {
  const [mode, setMode] = useState<"summary" | "json">("summary");
  if (value === null || value === undefined) return <p className="text-[13px] text-muted-foreground">{empty}</p>;
  const structured = typeof value === "object";
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {receipt && <EffectReceiptCard value={value} />}
      {structured && (
        <div className="flex items-center justify-between gap-2">
          <div role="radiogroup" aria-label="View" className="inline-flex rounded-lg border border-border p-0.5">
            {(["summary", "json"] as const).map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={mode === option}
                className={cn(
                  "h-6 rounded-md px-2.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                  mode === option ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => setMode(option)}
              >
                {option === "summary" ? "Summary" : "JSON"}
              </button>
            ))}
          </div>
          {mode === "summary" && <CopyButton text={JSON.stringify(value, null, 2)} label="Copy JSON" />}
        </div>
      )}
      {!structured || mode === "json"
        ? structured ? <JsonView value={value} /> : <div className="text-[13px]"><Scalar name="value" value={value} /></div>
        : <div className="rounded-xl border border-border px-3"><Fields value={value} depth={0} /></div>}
    </div>
  );
}
