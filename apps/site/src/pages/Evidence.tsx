import { ProvenancePanel, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tag, cn } from "@agentflow/ui";
import { Fragment, type ReactNode } from "react";
import { evidence } from "../data.js";
import type { MeasuredCampaign, SimulatedCampaign } from "../../evidence/schema.js";
import { measuredTrials } from "../../evidence/derive.js";
import { campaignUrl, count, ms, outcomes, pct, shortRevision } from "../lib/format.js";
import { SCENARIOS, SYSTEMS } from "../lib/scenarios.js";
import { container, foot, lede, section, sectionTitle, textLink } from "../lib/ui.js";

const nullableMs = (value: number | null) => (value === null ? "–" : ms(value));
const th = "type-eyebrow h-auto text-balance whitespace-normal px-2.5 py-2.5 align-bottom font-medium leading-snug text-muted-foreground first:pl-5 last:pr-5";
const thNum = cn(th, "text-right");
const td = "whitespace-nowrap px-2.5 py-2.5 text-[13px] first:pl-5 last:pr-5";
/** Numeric cells: right-aligned mono with tabular figures and a slashed zero. */
const tdNum = cn(td, "text-right font-mono text-[12.5px] tabular");
const code = "font-mono text-[12px]";
const unknown = "rounded-md bg-muted px-1.5 py-0.5";
/** System and scenario identifiers as small mono chips. */
const idChip = "inline-flex h-5 items-center rounded-md border border-border bg-background px-1.5 font-mono text-[11px] text-foreground";

/** A count: zero recedes to gray so the non-zero cells carry the reading. */
function Num({ value, children }: { value: number; children?: ReactNode }) {
  return <span className={value === 0 ? "text-muted-foreground" : "text-foreground"}>{children ?? count(value)}</span>;
}

/** A duplicate effect is the failure the runtime exists to prevent: a non-zero count is a solid ink chip. */
function Duplicates({ value }: { value: number }) {
  return value > 0 ? <Tag solid className="font-mono text-[11px] tracking-normal">{count(value)}</Tag> : <Num value={0} />;
}

/** Completion rate in ink, its 95% interval beside it in small gray. Same figures as format.interval(). */
function Interval({ value }: { value: { estimate: number; lower: number; upper: number } }) {
  return (
    <span className="inline-flex items-baseline justify-end gap-1.5">
      <span className="font-medium text-foreground">{pct(value.estimate)}</span>
      <span className="text-[11px] text-muted-foreground">({pct(value.lower)}–{pct(value.upper)})</span>
    </span>
  );
}

/** Column label that wraps only between words (never at "re-runs"); the text itself is unchanged. */
function HeadLabel({ label }: { label: string }) {
  const words = label.split(" ");
  return (
    <>
      {words.map((word, index) => (
        <Fragment key={index}>
          {index > 0 ? " " : null}
          <span className="whitespace-nowrap">{word}</span>
        </Fragment>
      ))}
    </>
  );
}

function ScrollTable({ label, children }: { label: string; children: ReactNode }) {
  // A bounded scroll box, so the header row can stick while a long table scrolls.
  return (
    <div className="max-h-[70vh] overflow-auto border-y border-border" tabIndex={0} role="region" aria-label={label}>
      {children}
    </div>
  );
}

export function Evidence() {
  const measured = evidence.measured;
  const simulated = evidence.simulated;

  return (
    <div>
      <header className={cn(container, "pb-12 pt-16 md:pt-20")}>
        <h1 className="type-display text-[44px] md:text-[56px]">Evidence ledger</h1>
        <p className={cn(lede, "mt-5")}>
          Every campaign the README cites, read from its <code className={cn(code, "text-foreground")}>summary.json</code> and{" "}
          <code className={cn(code, "text-foreground")}>manifest.json</code> when this site was built. Measured campaigns ran real API,
          worker and baseline processes against PostgreSQL and Redis, with SIGKILL at named boundaries and an independent receiver
          ledger: {count(measuredTrials(evidence))} trials, plus two demo runs. The seeded simulator is a model and sits in its own
          section below.
        </p>
        <nav className="mt-8 flex flex-wrap gap-2" aria-label="Campaigns">
          {[...measured, ...simulated].map((campaign) => (
            <a
              key={campaign.dir}
              href={`#${campaign.dir}`}
              data-provenance={campaign.provenance}
              className={cn(
                "rounded-full border px-3 py-1 text-[13px] transition-colors hover:border-foreground",
                campaign.provenance === "measured" ? "border-border" : "border-dashed border-border-strong bg-muted/50",
              )}
            >
              {campaign.title}
            </a>
          ))}
          <a href="#scenarios" className="rounded-full px-3 py-1 text-[13px] text-muted-foreground hover:text-foreground">Scenarios and systems</a>
          <a href="#limitations" className="rounded-full px-3 py-1 text-[13px] text-muted-foreground hover:text-foreground">Limitations</a>
        </nav>
      </header>

      <section aria-labelledby="measured-title" className={section}>
        <div className={cn(container, "flex flex-col gap-6")}>
          <h2 id="measured-title" className={sectionTitle}>
            Measured: real processes, real crashes
          </h2>
          {measured.map((campaign) => (
            <MeasuredLedger key={campaign.dir} campaign={campaign} />
          ))}
        </div>
      </section>

      <section aria-labelledby="simulated-title" className={cn(section, "bg-muted/30")}>
        <div className={cn(container, "flex flex-col gap-6")}>
          <h2 id="simulated-title" className={sectionTitle}>
            Modelled: the seeded simulator, not the runtime
          </h2>
          <p className={lede}>
            The simulator's latencies are fixed per-operation constants plus a sampled checkpoint cost, and its receiver behaviour is
            written into the model. It is deterministic for these conditions, so its trial counts add no statistical evidence about the
            real runtime.
          </p>
          {simulated.map((campaign) => (
            <SimulatedLedger key={campaign.dir} campaign={campaign} />
          ))}
        </div>
      </section>

      <section id="scenarios" aria-labelledby="glossary-title" className={section}>
        <div className={container}>
          <h2 id="glossary-title" className={sectionTitle}>
            Scenarios and systems
          </h2>
          <div className="mt-10 grid gap-10 md:grid-cols-2">
            {[
              SCENARIOS.map((scenario) => ({ id: scenario.id, term: <><code className={code}>{scenario.id}</code> {scenario.name}</>, text: scenario.description })),
              SYSTEMS.map((system) => ({ id: system.id, term: <code className={code}>{system.id}</code>, text: system.description })),
            ].map((entries, index) => (
              <dl key={index} className="m-0">
                {entries.map((entry) => (
                  <div key={entry.id} className="border-b border-border py-3 first:pt-0">
                    <dt className="text-[14px] font-medium">{entry.term}</dt>
                    <dd className="m-0 mt-1 text-[13px] leading-relaxed text-muted-foreground">{entry.text}</dd>
                  </div>
                ))}
              </dl>
            ))}
          </div>
        </div>
      </section>

      <section id="limitations" aria-labelledby="limits-title" className={section}>
        <div className={container}>
          <h2 id="limits-title" className={sectionTitle}>
            Limitations and threats to validity
          </h2>
          <ul className="m-0 mt-10 grid list-none gap-3 p-0 md:grid-cols-2 [&_li]:rounded-xl [&_li]:bg-muted/50 [&_li]:p-5 [&_li]:text-[13px] [&_li]:leading-relaxed [&_li]:text-muted-foreground [&_strong]:block [&_strong]:pb-1 [&_strong]:text-[14px] [&_strong]:font-medium [&_strong]:text-foreground">
              <li>
                <strong>Sample size.</strong> Real campaigns ran a handful of trials per condition. Intervals are Wilson (rates);
                percentiles are descriptive. Zero failures in five trials bounds the rate only loosely.
              </li>
              <li>
                <strong>Testbed.</strong> One machine, containerized PostgreSQL and Redis. No network partitions or multi-node
                scheduling.
              </li>
              <li>
                <strong>Provider.</strong> Campaigns use a deterministic scripted provider. Live models are not deterministic, and
                no live-provider campaign has been run. Token counts are word-count estimates.
              </li>
              <li>
                <strong>Baseline fidelity.</strong> DBOS runs its real SDK on a matched subset. C1 and C2 are in-repo
                reimplementations, not the products, and none was tuned by its maintainers.
              </li>
              <li>
                <strong>Workload shape.</strong> The reference workflow makes one LLM call per agent step; the multi-call workload
                is one scripted loop with a fixed crash point, not a distribution of real agent traces.
              </li>
              <li>
                <strong>What the checks prove.</strong> The report hash and citation checks prove artifact integrity, not report
                quality. Checkpoint grouping exists only in the simulator.
              </li>
          </ul>
        </div>
      </section>
    </div>
  );
}

function CampaignMeta({ campaign }: { campaign: MeasuredCampaign | SimulatedCampaign }) {
  const items: Array<[string, ReactNode]> = [
    ["Directory", <a key="d" href={campaignUrl(campaign.dir)} rel="noreferrer" className={cn(textLink, code, "font-normal")}>{campaign.dir}</a>],
    ...(campaign.provenance === "measured"
      ? ([
          ["Source", <span key="s" className={code}>{shortRevision(campaign.sourceRevision)}{campaign.dirtyTree ? <span className="font-sans text-muted-foreground"> + uncommitted (diff hash in manifest)</span> : null}</span>],
          ["Workload", <span key="w" className={code}>{campaign.workload}, {campaign.provider} provider</span>],
        ] as Array<[string, ReactNode]>)
      : ([["Experiment", <span key="e" className={cn(code, "break-all")}>{campaign.experimentId}</span>]] as Array<[string, ReactNode]>)),
    ["Trials per condition", <span key="t" className={cn(code, "tabular")}>{count(campaign.trialsPerCondition)}</span>],
  ];
  return (
    <dl className="m-0 mt-3 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border pt-3 md:grid-cols-4">
      {items.map(([label, value]) => (
        <div key={label} className="flex min-w-0 flex-col gap-1">
          <dt className="type-eyebrow">{label}</dt>
          <dd className="m-0 min-w-0 text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function MeasuredLedger({ campaign }: { campaign: MeasuredCampaign }) {
  const showJournal = campaign.groups.some((group) => group.journalReplays !== undefined);
  return (
    <ProvenancePanel
      id={campaign.dir}
      kind="measured"
      showKind
      aria-labelledby={`${campaign.dir}-title`}
      title={<span id={`${campaign.dir}-title`} className="type-h2">{campaign.title}</span>}
      meta={<CampaignMeta campaign={campaign} />}
      className="scroll-mt-24 overflow-hidden [&>div:last-child]:px-0 [&>div:last-child]:pb-4"
    >
      <ScrollTable label={`${campaign.title} results`}>
        <Table containerClassName="overflow-visible">
          <TableHeader className="sticky top-0 z-[1] bg-card shadow-[inset_0_-1px_0_var(--border)]">
            <TableRow className="border-b-0 hover:bg-transparent">
              {[["System", false], ["Scenario", false], ["n", true], ["Outcomes", false], ["Completed (95% CI)", true], ["Duplicate effects", true], ["Committed re-runs", true], ["LLM calls repeated", true], ...(showJournal ? [["Journal replays", true] as const] : []), ["p95 checkpoint", true], ["p95 recovery", true]].map(([label, numeric]) => (
                <TableHead key={String(label)} scope="col" className={numeric ? thNum : th}><HeadLabel label={String(label)} /></TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {campaign.groups.map((group) => (
              <TableRow key={`${group.system}-${group.scenario}`} className="hover:bg-muted/50">
                <TableHead scope="row" className={cn(td, "h-auto font-normal")}><span className={idChip}>{group.system}</span></TableHead>
                <TableCell className={td}><span className={idChip}>{group.scenario}</span></TableCell>
                <TableCell className={tdNum}><Num value={group.trials} /></TableCell>
                <TableCell className={cn(td, "font-mono text-[12px]")}><span className={group.outcomes.UNKNOWN ? unknown : undefined}>{outcomes(group.outcomes)}</span></TableCell>
                <TableCell className={tdNum}><Interval value={group.completion} /></TableCell>
                <TableCell className={tdNum}><Duplicates value={group.duplicates} /></TableCell>
                <TableCell className={tdNum}><Num value={group.committedReexecutions} /></TableCell>
                <TableCell className={tdNum}><Num value={group.repeatedLlmCalls} /></TableCell>
                {showJournal ? <TableCell className={tdNum}><Num value={group.journalReplays ?? 0} /></TableCell> : null}
                <TableCell className={cn(tdNum, group.p95CheckpointMs === null && "text-muted-foreground")}>{nullableMs(group.p95CheckpointMs)}</TableCell>
                <TableCell className={cn(tdNum, group.p95RecoveryMs === null && "text-muted-foreground")}>{nullableMs(group.p95RecoveryMs)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ScrollTable>
      <p className={cn(foot, "px-5 pt-4")}>
        Counts are totals over the condition's trials. Recovery is crash to resumed operation and depends on the lease length the
        campaign used.
      </p>
    </ProvenancePanel>
  );
}

function SimulatedLedger({ campaign }: { campaign: SimulatedCampaign }) {
  return (
    <ProvenancePanel
      id={campaign.dir}
      kind="modelled"
      aria-labelledby={`${campaign.dir}-title`}
      title={<span id={`${campaign.dir}-title`} className="type-h2">{campaign.title}</span>}
      meta={<CampaignMeta campaign={campaign} />}
      className="scroll-mt-24 overflow-hidden [&>div:last-child]:px-0 [&>div:last-child]:pb-4"
    >
      <ScrollTable label={`${campaign.title} model output`}>
        <Table containerClassName="overflow-visible">
          <TableHeader className="sticky top-0 z-[1] bg-card shadow-[inset_0_-1px_0_var(--border)]">
            <TableRow className="border-b-0 hover:bg-transparent">
              {[["System", false], ["Scenario", false], ["Checkpoint group", false], ["n", true], ["Completed (95% CI)", true], ["Duplicate effects", true], ["Unknown outcomes", true], ["Median repeated ops", true], ["Median elapsed", true]].map(([label, numeric]) => (
                <TableHead key={String(label)} scope="col" className={numeric ? thNum : th}><HeadLabel label={String(label)} /></TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {campaign.groups.map((group) => (
              <TableRow key={`${group.system}-${group.scenario}-${group.checkpointGranularity}`} className="hover:bg-background/70">
                <TableHead scope="row" className={cn(td, "h-auto font-normal")}><span className={idChip}>{group.system}</span></TableHead>
                <TableCell className={td}><span className={idChip}>{group.scenario}</span></TableCell>
                <TableCell className={cn(td, "font-mono text-[12px]")}>g = {group.checkpointGranularity}</TableCell>
                <TableCell className={tdNum}><Num value={group.trials} /></TableCell>
                <TableCell className={tdNum}><Interval value={group.completion} /></TableCell>
                <TableCell className={tdNum}><Duplicates value={group.duplicateEffects} /></TableCell>
                <TableCell className={tdNum}><Num value={group.unknownOutcomes} /></TableCell>
                <TableCell className={tdNum}><Num value={group.medianRepeatedOperations} /></TableCell>
                <TableCell className={tdNum}>{ms(group.medianElapsedMs)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ScrollTable>
    </ProvenancePanel>
  );
}
