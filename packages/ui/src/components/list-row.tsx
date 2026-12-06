import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.js";

export interface ListRowProps extends Omit<ComponentProps<"div">, "title"> {
  icon?: ReactNode;
  /** Leading mono value, e.g. a time. */
  lead?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** Right-aligned gray meta, e.g. "12m ago". */
  meta?: ReactNode;
  /** Trailing chip, e.g. a <Tag/>. */
  trailing?: ReactNode;
}

/** One hairline-divided activity row: [icon|lead] title … meta [tag]. */
export function ListRow({ icon, lead, title, description, meta, trailing, className, ...rest }: ListRowProps) {
  return (
    <div className={cn("flex min-h-10 items-center gap-3 border-b border-border py-2 last:border-b-0", className)} {...rest}>
      {icon && <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground" aria-hidden="true">{icon}</span>}
      {lead && <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{lead}</span>}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] text-foreground">{title}</div>
        {description && <div className="truncate text-xs text-muted-foreground">{description}</div>}
      </div>
      {meta && <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{meta}</span>}
      {trailing}
    </div>
  );
}
