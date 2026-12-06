import type { ComponentProps } from "react";
import { cn } from "../lib/utils.js";

/** Small uppercase chip, e.g. HEARING / FILING in a list row. `solid` inverts it for the one thing that must stand out. */
export function Tag({ solid = false, className, ...rest }: ComponentProps<"span"> & { solid?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-[4px] border px-1.5 text-[10.5px] font-medium uppercase leading-none tracking-[0.04em]",
        solid ? "border-foreground bg-foreground text-background" : "border-border bg-muted/60 text-subtle-foreground",
        className,
      )}
      {...rest}
    />
  );
}
