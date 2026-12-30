import { Bot, Cog, FileCheck2, Send, Server, Sparkles } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@agentflow/ui";
import { Badge, Tooltip } from "../design/index.js";
import { liveProviderLabel, runMode } from "../new-run.js";

/** "Scripted" vs "Live · Gemini", so evaluation runs and real-provider runs are never confused. */
export function ProviderBadge({ providers }: { providers: string[] | undefined }) {
  const mode = runMode(providers);
  if (mode.kind === "none") return <span className="text-muted-foreground">—</span>;
  if (mode.kind === "scripted") {
    return (
      <Tooltip content="Deterministic evaluation provider: no API key, no cost; token counts are estimates">
        <span tabIndex={0}><Badge tone="neutral">Scripted</Badge></span>
      </Tooltip>
    );
  }
  return (
    <Tooltip content={`Real provider calls via ${mode.provider}; tokens are billed`}>
      <span tabIndex={0}><Badge tone="accent"><Sparkles size={12} aria-hidden="true" />{liveProviderLabel(mode.provider)}</Badge></span>
    </Tooltip>
  );
}

const stepTypes: Record<string, { label: string; icon: ReactNode }> = {
  DETERMINISTIC: { label: "Deterministic", icon: <Cog size={16} /> },
  AGENT: { label: "Agent", icon: <Bot size={16} /> },
  APPROVAL: { label: "Approval", icon: <FileCheck2 size={16} /> },
  TOOL: { label: "Side effect", icon: <Send size={16} /> },
  REMOTE: { label: "Your worker", icon: <Server size={16} /> },
};

export function stepType(kind: string): { label: string; icon: ReactNode } {
  return stepTypes[kind] ?? { label: kind, icon: <Cog size={16} /> };
}

/** Page container: one width, one rhythm, salhakar-style generous whitespace. */
export const pageClass = "page mx-auto flex w-full max-w-[1400px] flex-col gap-6 px-4 pb-16 pt-6 md:px-8";

/** "Good afternoon" for the local hour. */
export function greeting(date = new Date()): string {
  const hour = date.getHours();
  return hour < 5 ? "Good evening" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
}

export function PageHeader({
  title, description, actions, meta, eyebrow,
}: { title: ReactNode; description?: ReactNode; actions?: ReactNode; meta?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <header className="page-header flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        {eyebrow && <p className="text-[13px] text-muted-foreground">{eyebrow}</p>}
        <h1 className="type-display text-[32px] md:text-[40px]">{title}</h1>
        {description && <p className="type-body max-w-3xl text-muted-foreground">{description}</p>}
        {meta && <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">{meta}</div>}
      </div>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-3">{actions}</div>}
    </header>
  );
}

/** Live/updated/stale indicator for polled data; reserves its width so nothing shifts. */
export function LiveIndicator({ updatedAt, refreshing, error, now }: { updatedAt: number | null; refreshing: boolean; error: string | null; now: number }) {
  const stale = error !== null && updatedAt !== null;
  const seconds = updatedAt === null ? null : Math.max(0, Math.round((now - updatedAt) / 1_000));
  const text = stale ? "Connection lost · showing last data" : updatedAt === null ? "Connecting…" : seconds! < 3 ? "Live" : `Updated ${seconds}s ago`;
  return (
    <span
      className={cn("inline-flex min-w-32 items-center justify-end gap-1.5 text-xs tabular", stale ? "font-medium text-foreground" : "text-muted-foreground")}
      role="status"
      aria-live="polite"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          stale ? "border border-foreground bg-background" : "bg-foreground",
          refreshing && !stale && "motion-safe:animate-pulse",
        )}
      />
      {text}
    </span>
  );
}

/** Shared table styling over the shadcn Table primitives. */
export const tableHead = "type-eyebrow h-10 px-4 font-medium text-muted-foreground first:pl-5 last:pr-5";
export const tableCell = "px-4 text-[13px] first:pl-5 last:pr-5";
export const numCell = "text-right font-mono tabular";
