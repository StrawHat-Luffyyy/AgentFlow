import { AlertTriangle, Check, Circle, CircleDashed, Clock, Loader, X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.js";

/** Status tones. Monochrome: a tone is told apart by fill weight and icon, never by hue. */
export type StatusTone = "success" | "warning" | "danger" | "info" | "waiting" | "neutral";

const toneClass: Record<StatusTone, string> = {
  success: "border-border-strong bg-background text-foreground",
  info: "border-border-strong bg-background text-foreground",
  waiting: "border-foreground border-dashed bg-background text-foreground",
  warning: "border-transparent bg-muted text-foreground font-semibold",
  danger: "border-foreground bg-foreground text-background",
  neutral: "border-transparent bg-muted text-muted-foreground",
};

const toneIcon: Record<StatusTone, typeof Check> = {
  success: Check,
  info: Loader,
  waiting: Clock,
  warning: AlertTriangle,
  danger: X,
  neutral: Circle,
};

export interface StatusChipProps extends Omit<ComponentProps<"span">, "children"> {
  tone: StatusTone;
  children: ReactNode;
  size?: "sm" | "md";
  /** Spin the icon (an in-flight status such as RUNNING). */
  live?: boolean;
}

/** A status label with an icon. Pass `className`/`title` through for marker classes such as `.pill`. */
export function StatusChip({ tone, children, size = "md", live = false, className, ...rest }: StatusChipProps) {
  const Icon = live ? Loader : toneIcon[tone] ?? CircleDashed;
  return (
    <span
      data-tone={tone}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border font-medium leading-none",
        size === "sm" ? "h-5 px-2 text-[11px]" : "h-6 px-2.5 text-xs",
        toneClass[tone],
        className,
      )}
      {...rest}
    >
      <Icon aria-hidden="true" className={cn(size === "sm" ? "size-3" : "size-3.5", live && "motion-safe:animate-spin")} strokeWidth={2.25} />
      {children}
    </span>
  );
}
