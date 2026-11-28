import { count } from "../lib/format.js";

/** A count written into a ledger slot. Zero is drawn as the empty slot, not omitted. */
export function Tally({ value }: { value: number }) {
  if (value === 0) {
    return (
      <span className="tally tally--zero" role="img" aria-label="zero">
        <span className="tally-slot" />
        <span className="tally-zero">0</span>
      </span>
    );
  }
  return <span className="tally">{count(value)}</span>;
}
