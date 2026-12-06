import { Skeleton as UiSkeleton, StatusChip, Tag as UiTag, cn } from "@agentflow/ui";
import { AlertTriangle, Check, Copy, Info, RotateCw } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { humanize } from "../lib/format.js";
import { Button } from "./controls.js";
import { statusTone, type Tone } from "./status.js";

/* ------------------------------------------------------------------- Badges */
/** Run/step status. `.pill[title]` is a stable marker the e2e tests select on. */
export function StatusPill({ value, size = "md" }: { value: string; size?: "sm" | "md" }) {
  return (
    <StatusChip tone={statusTone(value)} size={size} live={value === "RUNNING"} className="pill" title={value}>
      {humanize(value)}
    </StatusChip>
  );
}

/** Small neutral label (a role, a provider, a version). `accent` is the one inverted variant. */
export function Badge({ tone = "neutral", children, title }: { tone?: Tone | "accent"; children: ReactNode; title?: string }) {
  return (
    <span
      className={cn(
        "badge inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11.5px] font-medium leading-none whitespace-nowrap",
        tone === "accent" || tone === "danger"
          ? "border-foreground bg-foreground text-background"
          : tone === "neutral"
            ? "border-border bg-muted/60 text-subtle-foreground"
            : "border-border-strong bg-background text-foreground",
      )}
      title={title}
    >
      {children}
    </span>
  );
}

/** Quiet uppercase label, e.g. a step type. */
export function Tag({ children }: { children: ReactNode }) {
  return <UiTag>{children}</UiTag>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 items-center rounded-[5px] border border-border bg-muted/60 px-1.5 font-mono text-[10.5px] text-muted-foreground">
      {children}
    </kbd>
  );
}

/* -------------------------------------------------------------------- Cards */
export function Card({
  title, meta, actions, children, className = "", padded = true, id,
}: { title?: ReactNode; meta?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; padded?: boolean; id?: string }) {
  return (
    <section
      className={cn("card min-w-0 overflow-hidden rounded-xl border border-border bg-card", className)}
      aria-labelledby={title && id ? `${id}-title` : undefined}
    >
      {(title || actions) && (
        <header className="flex min-h-12 items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex min-w-0 items-baseline gap-2.5">
            {title && <h2 id={id ? `${id}-title` : undefined} className="truncate text-sm font-medium tracking-tight">{title}</h2>}
            {meta && <span className="truncate text-xs text-muted-foreground">{meta}</span>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={padded ? "p-5" : undefined}>{children}</div>
    </section>
  );
}

export function KeyValue({ items, columns = 1 }: { items: ReadonlyArray<{ label: ReactNode; value: ReactNode; mono?: boolean }>; columns?: 1 | 2 | 3 }) {
  return (
    <dl className={cn("grid gap-x-6 gap-y-3", columns === 2 && "sm:grid-cols-2", columns === 3 && "sm:grid-cols-3")}>
      {items.map((item, index) => (
        <div className="flex min-w-0 flex-col gap-0.5" key={index}>
          <dt className="text-xs text-muted-foreground">{item.label}</dt>
          <dd className={cn("m-0 min-w-0 break-words text-[13px]", item.mono && "font-mono text-xs")}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/* ----------------------------------------------------------------- Feedback */
export function Skeleton({ width = "100%", height = 12, radius }: { width?: number | string; height?: number; radius?: number }) {
  return <UiSkeleton className="block" style={{ width, height, borderRadius: radius }} aria-hidden="true" />;
}

export function EmptyState({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
      {icon && (
        <span className="mb-1 flex size-10 items-center justify-center rounded-xl border border-border text-muted-foreground [&_svg]:size-5" aria-hidden="true">
          {icon}
        </span>
      )}
      <h3 className="text-sm font-medium">{title}</h3>
      {children && <p className="max-w-md text-[13px] text-muted-foreground">{children}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = "Something went wrong", message, onRetry }: { title?: string; message: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-12 text-center" role="alert">
      <span className="mb-1 flex size-10 items-center justify-center rounded-xl border border-foreground text-foreground" aria-hidden="true">
        <AlertTriangle size={20} />
      </span>
      <h3 className="text-sm font-medium">{title}</h3>
      <p className="max-w-md text-[13px] text-muted-foreground">{message}</p>
      {onRetry && <div className="mt-2"><Button size="sm" icon={<RotateCw />} onClick={onRetry}>Retry</Button></div>}
    </div>
  );
}

export function InlineAlert({ tone = "danger", children, action }: { tone?: "danger" | "warning" | "info"; children: ReactNode; action?: ReactNode }) {
  const Icon = tone === "info" ? Info : AlertTriangle;
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px]",
        tone === "danger" ? "border-destructive/40 bg-background text-foreground" : "border-border-strong bg-muted/60",
      )}
      role={tone === "danger" ? "alert" : "status"}
    >
      <Icon size={16} aria-hidden="true" className={cn("mt-0.5 shrink-0", tone === "danger" ? "text-destructive" : "text-foreground")} />
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}

export function ProgressBar({ value, total, label }: { value: number; total: number; label: string; tone?: Tone }) {
  const percent = total === 0 ? 0 : Math.min(100, Math.round((value / total) * 100));
  return (
    <div
      className="h-1 w-full min-w-16 overflow-hidden rounded-full bg-muted"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={value}
      aria-valuetext={`${value} of ${total}`}
    >
      <span className="block h-full rounded-full bg-foreground transition-[width] duration-300" style={{ width: `${percent}%` }} />
    </div>
  );
}

/* ---------------------------------------------------------------- CodeBlock */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={copied ? "Copied" : label}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setCopied(false), 1_500);
        });
      }}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
  );
}

export function CodeBlock({ value, empty = "Nothing recorded.", maxHeight = 420, label }: { value: unknown; empty?: string; maxHeight?: number; label?: string }) {
  if (value === null || value === undefined) return <p className="text-[13px] text-muted-foreground">{empty}</p>;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <div className="relative overflow-hidden rounded-xl border border-border bg-muted/50">
      <div className="absolute right-2 top-2 z-10 flex items-center gap-2">
        {label && <span className="text-[11px] text-muted-foreground">{label}</span>}
        <CopyButton text={text} label="Copy to clipboard" />
      </div>
      <pre
        tabIndex={0}
        className="m-0 overflow-auto p-4 pr-12 font-mono text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        style={{ maxHeight }}
      >
        {text}
      </pre>
    </div>
  );
}

/** Monospace identifier with a copy affordance, e.g. a run ID or a hash. */
export function IdChip({ value, display }: { value: string; display?: string }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      <code className="font-mono text-xs text-muted-foreground" title={value}>{display ?? value}</code>
      <CopyButton text={value} label={`Copy ${value}`} />
    </span>
  );
}

/* ----------------------------------------------------------------- Timeline */
export interface TimelineItem {
  id: string;
  tone: Tone;
  title: ReactNode;
  meta?: ReactNode;
  detail?: ReactNode;
  selected?: boolean;
  onSelect?: () => void;
}

/** Monochrome markers: committed = filled, failed = filled with a ring, pending = hollow, waiting = dashed. */
const markerClass: Record<Tone, string> = {
  success: "bg-foreground border-foreground",
  danger: "bg-foreground border-foreground ring-2 ring-foreground/25 ring-offset-1 ring-offset-background",
  info: "bg-background border-foreground border-2",
  warning: "bg-muted-foreground border-muted-foreground",
  waiting: "bg-background border-foreground border-dashed",
  neutral: "bg-background border-border-strong",
};

export function Timeline({ items, label }: { items: readonly TimelineItem[]; label: string }) {
  return (
    <ol className="relative m-0 flex list-none flex-col p-0" aria-label={label}>
      {items.map((item, index) => {
        const body = (
          <>
            <span className="relative flex w-3 shrink-0 justify-center self-stretch" aria-hidden="true">
              {index < items.length - 1 && <span className="absolute left-1/2 top-4 -bottom-4 w-px -translate-x-1/2 bg-border" />}
              <span className={cn("relative mt-[5px] size-2.5 rounded-full border", markerClass[item.tone])} />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 flex-wrap items-center gap-2 text-[13px]">{item.title}</span>
              {item.meta && <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">{item.meta}</span>}
              {item.detail && <span className="text-xs text-muted-foreground">{item.detail}</span>}
            </span>
          </>
        );
        const rowClass = cn(
          "flex w-full gap-3 rounded-lg px-2 py-2.5 text-left",
          item.selected && "bg-accent",
        );
        return (
          <li key={item.id} className={cn("timeline-item", item.selected && "is-selected")}>
            {item.onSelect
              ? (
                <button
                  type="button"
                  className={cn(rowClass, "outline-none transition-colors hover:bg-accent/70 focus-visible:ring-2 focus-visible:ring-ring")}
                  aria-current={item.selected ? "step" : undefined}
                  onClick={item.onSelect}
                >
                  {body}
                </button>
              )
              : <div className={rowClass}>{body}</div>}
          </li>
        );
      })}
    </ol>
  );
}

/* -------------------------------------------------------------------- Brand */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <span className="inline-grid flex-none place-items-center rounded-[6px] bg-foreground text-background" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2 2 7l10 5 10-5-10-5Z" />
        <path d="m2 17 10 5 10-5" />
        <path d="m2 12 10 5 10-5" />
      </svg>
    </span>
  );
}
