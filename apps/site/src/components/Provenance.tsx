import { Tag, cn } from "@agentflow/ui";
import { ArrowUpRight } from "lucide-react";
import { campaignUrl } from "../lib/format.js";

/** The source line every figure carries: measured or modelled, and the campaign directory it came from. */
export function Provenance({ provenance, source, note }: { provenance: "measured" | "simulated"; source: string; note?: string }) {
  const measured = provenance === "measured";
  return (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-provenance={provenance}>
      <Tag className={cn(!measured && "border-dashed border-border-strong bg-transparent")}>{measured ? "Measured" : "Modelled"}</Tag>
      <a
        href={campaignUrl(source)}
        rel="noreferrer"
        className="inline-flex items-center gap-0.5 font-mono text-[11.5px] text-foreground underline-offset-4 hover:underline"
      >
        {source}
        <ArrowUpRight className="size-3 text-muted-foreground" aria-hidden="true" />
      </a>
      {note ? <span>{note}</span> : null}
    </span>
  );
}
