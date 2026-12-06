import { count } from "../lib/format.js";

/** A count written into a ledger slot. Zero is drawn as an empty dashed slot, not omitted. */
export function Tally({ value }: { value: number }) {
  if (value === 0) {
    return (
      <span
        className="inline-flex h-5 min-w-6 items-center justify-center rounded-[5px] border border-dashed border-border-strong px-1 align-[-3px] font-mono text-[11px] text-muted-foreground"
        role="img"
        aria-label="zero"
      >
        0
      </span>
    );
  }
  return <span className="font-mono font-medium tabular-nums text-foreground">{count(value)}</span>;
}
