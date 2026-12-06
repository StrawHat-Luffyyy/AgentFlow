import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.js";
import { Tag } from "./tag.js";

export type Provenance = "measured" | "modelled";

export interface ProvenancePanelProps extends Omit<ComponentProps<"section">, "title"> {
  kind: Provenance;
  title?: ReactNode;
  /** Right side of the header, e.g. a "View all" link. */
  actions?: ReactNode;
  /** Header meta under the title, e.g. the campaign source. */
  meta?: ReactNode;
}

/**
 * The one way to frame evidence. Measured results get a solid hairline; modelled (simulator) output gets a
 * dashed border on muted stock and always carries the "Model output" chip, so the two can never be conflated.
 */
export function ProvenancePanel({ kind, title, actions, meta, className, children, ...rest }: ProvenancePanelProps) {
  const modelled = kind === "modelled";
  return (
    <section
      data-provenance={kind}
      className={cn(
        "rounded-xl border",
        modelled ? "border-dashed border-border-strong bg-muted/50" : "border-border bg-card",
        className,
      )}
      {...rest}
    >
      {(title || actions || modelled) && (
        <header className="flex items-start justify-between gap-4 px-5 pb-1 pt-4">
          <div className="min-w-0">
            {title && <h3 className="text-sm font-medium text-foreground">{title}</h3>}
            {meta && <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {modelled && <Tag>Model output</Tag>}
            {actions}
          </div>
        </header>
      )}
      <div className="px-5 pb-5 pt-2">{children}</div>
    </section>
  );
}
