import { campaignUrl } from "../lib/format.js";

/** The source line every figure carries: measured or modelled, and the campaign directory it came from. */
export function Provenance({ provenance, source, note }: { provenance: "measured" | "simulated"; source: string; note?: string }) {
  return (
    <span className={`prov prov--${provenance}`}>
      <span className="prov-kind">{provenance === "measured" ? "Measured" : "Modelled"}</span>
      <a href={campaignUrl(source)} rel="noreferrer">
        {source}
      </a>
      {note ? <span className="prov-note">{note}</span> : null}
    </span>
  );
}
