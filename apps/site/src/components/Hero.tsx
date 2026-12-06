import { AgentFlowMark, Button, ListRow, ProvenancePanel, Tag, cn } from "@agentflow/ui";
import { ArrowRight, Check, CircleDashed, ShieldCheck, Zap } from "lucide-react";
import { lazy, Suspense } from "react";
import { Link } from "react-router";
import { measuredCampaign } from "../../evidence/derive.js";
import { evidence } from "../data.js";
import { campaignUrl } from "../lib/format.js";
import { scanRows, type ScanRow } from "../lib/slip.js";
import { useHeroBackdrop } from "../lib/hero-backdrop.js";
import { container, textLink } from "../lib/ui.js";
import { Tally } from "./Tally.js";

// The WebGL backdrop is its own chunk: three.js never loads on the critical path.
const HeroBackdrop = lazy(() => import("./HeroBackdrop.js"));

/** The static backdrop: a monochrome floor that darkens toward the fold. Also the reduced-motion and no-WebGL path. */
export function StaticBackdrop() {
  return (
    <div
      aria-hidden="true"
      className="absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_100%,color-mix(in_oklab,var(--foreground)_92%,transparent)_0%,color-mix(in_oklab,var(--foreground)_55%,transparent)_38%,transparent_72%)]"
    />
  );
}

export function Hero() {
  const showWebGl = useHeroBackdrop();
  return (
    <section aria-labelledby="hero-title" className="relative overflow-hidden">
      <div className={cn(container, "pb-6 pt-16 md:pt-24")}>
        <h1 id="hero-title" className="type-display max-w-4xl text-[48px] sm:text-[64px] md:text-[84px]">
          <span className="block text-foreground">Every step postmarked</span>
          {/* One serif accent per headline: the word the runtime exists to prevent. */}
          <span className="block text-muted-foreground">
            No write <em className="italic text-foreground">blindly</em> resent
          </span>
        </h1>
        <div className="mt-6 flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
          <p className="type-body max-w-xl text-muted-foreground">
            AgentFlow is a durable workflow runtime for AI agents. Each step commits to PostgreSQL before the next one starts, so a
            killed worker loses at most the step in flight, never the steps already committed.
          </p>
          <div className="flex shrink-0 items-center gap-5">
            <Button asChild>
              <Link to="/docs#run-locally">Run it locally</Link>
            </Button>
            <Link to="/evidence" className="inline-flex items-center gap-1.5 text-[14px] font-medium text-foreground underline-offset-4 hover:underline">
              Read the evidence <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </div>

      {/* Lower band: the framed preview sits on a floor that darkens toward the fold, as in the reference. */}
      <div className="relative pb-20 pt-10 md:pb-28">
        <div className="pointer-events-none absolute inset-x-0 bottom-0 top-[35%]" aria-hidden="true">
          <StaticBackdrop />
          {showWebGl ? (
            <Suspense fallback={null}>
              <HeroBackdrop />
            </Suspense>
          ) : null}
        </div>
        <div className={cn(container, "relative")}>
          <RunPreview />
        </div>
      </div>
    </section>
  );
}

const statusTag = (row: ScanRow) =>
  row.tone === "exception" ? <Tag solid>{row.status}</Tag> : row.tone === "approval" ? <Tag className="border-dashed border-foreground bg-transparent text-foreground">{row.status}</Tag> : <Tag>{row.status}</Tag>;

const rowIcon = (row: ScanRow) =>
  row.tone === "exception" ? <Zap className="size-4 text-foreground" /> : row.tone === "approval" ? <ShieldCheck className="size-4" /> : <Check className="size-4" />;

/** One measured run, framed like an app window: the scan history beside the receiver ledger. */
function RunPreview() {
  const trace = evidence.demo;
  const campaign = measuredCampaign(evidence, trace.dir);
  const rows = scanRows(trace);

  return (
    <figure className="m-0 overflow-hidden rounded-2xl border border-border bg-card shadow-frame">
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium">
          <AgentFlowMark size={18} className="text-foreground" />
          <span className="truncate">One measured run</span>
          <span className="hidden truncate font-mono text-xs font-normal text-muted-foreground sm:inline">· {trace.dir}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
          {trace.recordedOn}
          <Tag>{campaign.provider}</Tag>
        </span>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 bg-muted/30 p-3 sm:p-4 md:grid-cols-[minmax(0,1fr)_300px] md:p-5">
        <ProvenancePanel
          kind="measured"
          title="Scan history"
          meta={`${trace.steps.length} steps · ${trace.faults} injected SIGKILLs`}
          actions={<a href={campaignUrl(trace.dir)} rel="noreferrer" className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">View campaign ↗</a>}
        >
          <ol className="m-0 list-none p-0" aria-label={`Scan history of one measured run, read from evaluation-results/${trace.dir}`}>
            {rows.map((row) => (
              <li key={row.id}>
                <ListRow
                  icon={rowIcon(row)}
                  lead={<span className="inline-block w-14 whitespace-nowrap">{row.ordinal}{row.epoch !== null ? <span className="text-muted-foreground/70"> · e{row.epoch}</span> : null}</span>}
                  title={<code className={cn("font-mono text-[12.5px]", row.tone === "exception" && "font-semibold")}>{row.step}</code>}
                  description={row.note ?? undefined}
                  trailing={statusTag(row)}
                />
              </li>
            ))}
          </ol>
        </ProvenancePanel>

        <div className="flex min-w-0 flex-col gap-4">
          <ProvenancePanel kind="measured" title="Registered write" meta="Receiver ledger for this run">
            <p className="mb-3 font-mono text-xs text-muted-foreground">key …{trace.idempotencyKeyTail}</p>
            <dl className="m-0 grid grid-cols-3 gap-2">
              {[
                ["Deliveries", <span key="d" className="font-mono text-lg tabular">{trace.publishAttempts}</span>],
                ["Recorded", <span key="r" className="font-mono text-lg tabular">{trace.receiverEffects}</span>],
                ["Duplicates", <Tally key="x" value={trace.duplicates} />],
              ].map(([label, value]) => (
                <div key={String(label)} className="flex flex-col gap-1 rounded-lg border border-border p-2.5">
                  <dt className="text-[11px] text-muted-foreground">{label}</dt>
                  <dd className="m-0">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
              One idempotency key, so the receiver records the publication once however often it arrives.
            </p>
          </ProvenancePanel>

          <ProvenancePanel kind="measured" title="Return receipt">
            <div className="flex items-center justify-between gap-3">
              <div className="flex flex-col gap-0.5 text-xs text-muted-foreground">
                Approved by
                <code className="font-mono text-[12.5px] text-foreground">{trace.reviewerRole}</code>
              </div>
              <span
                role="img"
                aria-label={`Receipt ${trace.receiverStatus.toLowerCase()} on ${trace.recordedOn}`}
                className="flex flex-col items-center rounded-lg border-2 border-foreground px-3 py-1.5 text-center leading-tight"
              >
                <span className="text-[10px] uppercase tracking-[0.08em] text-muted-foreground">Receipt</span>
                <span className="text-xs font-semibold uppercase tracking-[0.04em]">{trace.receiverStatus}</span>
                <span className="font-mono text-[10px] text-muted-foreground">{trace.recordedOn}</span>
              </span>
            </div>
          </ProvenancePanel>
        </div>
      </div>

      <figcaption className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3 text-xs text-muted-foreground">
        <CircleDashed className="size-3.5" aria-hidden="true" />
        Read from{" "}
        <a href={campaignUrl(trace.dir)} rel="noreferrer" className={cn(textLink, "font-mono text-[11.5px] font-normal")}>
          evaluation-results/{trace.dir}
        </a>
        ({campaign.provider} provider, {trace.recordedOn}).
      </figcaption>
    </figure>
  );
}
