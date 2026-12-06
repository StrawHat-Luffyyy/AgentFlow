import type { ComponentProps } from "react";
import { cn } from "../lib/utils.js";

/** Quiet group label, e.g. "Modules" above sidebar items. */
export function SectionLabel({ className, ...rest }: ComponentProps<"div">) {
  return <div className={cn("px-2 pb-1 pt-3 text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground", className)} {...rest} />;
}
