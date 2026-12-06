import { ProvenancePanel, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@agentflow/ui";
import type { ReactNode } from "react";
import { evidence } from "../data.js";
import type { MeasuredCampaign, SimulatedCampaign } from "../../evidence/schema.js";
import { measuredTrials } from "../../evidence/derive.js";
import { Provenance } from "../components/Provenance.js";
import { campaignUrl, count, interval, ms, outcomes, shortRevision } from "../lib/format.js";
import { SCENARIOS, SYSTEMS } from "../lib/scenarios.js";
import { container, foot, lede, section, sectionTitle, textLink } from "../lib/ui.js";

const nullableMs = (value: number | null) => (value === null ? "–" : ms(value));
const th = "h-10 whitespace-nowrap px-3 text-xs font-normal text-muted-foreground first:pl-5 last:pr-5";
const td = "whitespace-nowrap px-3 py-2.5 text-[13px] tabular-nums first:pl-5 last:pr-5";
const code = "font-mono text-[12px]";
/** A non-zero duplicate count is the failure the runtime exists to prevent: drawn heavy, never by colour. */
const bad = "font-semibold underline decoration-2 underline-offset-4";
const unknown = "rounded-md bg-muted px-1.5 py-0.5";

function ScrollTable({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="overflow-x-auto border-y border-border" tabIndex={0} role="region" aria-label={label}>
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
        <h1 className="text-display text-[44px] md:text-[56px]">Evidence ledger</h1>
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
          ["Source", <><code className={code}>{shortRevision(campaign.sourceRevision)}</code>{campaign.dirtyTree ? " plus uncommitted changes (diff hash in manifest)" : ""}</>],
          ["Workload", `${campaign.workload}, ${campaign.provider} provider`],
        ] as Array<[string, ReactNode]>)
      : ([["Experiment", <code key="e" className={code}>{campaign.experimentId}</code>]] as Array<[string, ReactNode]>)),
    ["Trials per condition", count(campaign.trialsPerCondition)],
  ];
  return (
    <dl className="m-0 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
      {items.map(([label, value]) => (
        <div key={label} className="flex gap-1.5">
          <dt>{label}</dt>
          <dd className="m-0 text-foreground">{value}</dd>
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
      aria-labelledby={`${campaign.dir}-title`}
      title={<span id={`${campaign.dir}-title`} className="text-[16px]">{campaign.title}</span>}
      meta={<CampaignMeta campaign={campaign} />}
      className="scroll-mt-24 overflow-hidden [&>div]:px-0 [&>div]:pb-4"
    >
      <ScrollTable label={`${campaign.title} results`}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {["System", "Scenario", "n", "Outcomes", "Completed (95% CI)", "Duplicate effects", "Committed re-runs", "LLM calls repeated", ...(showJournal ? ["Journal replays"] : []), "p95 checkpoint", "p95 recovery"].map((label) => (
                <TableHead key={label} scope="col" className={th}>{label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {campaign.groups.map((group) => (
              <TableRow key={`${group.system}-${group.scenario}`}>
                <TableHead scope="row" className={cn(td, "h-auto font-normal text-foreground")}><code className={code}>{group.system}</code></TableHead>
                <TableCell className={td}><code className={code}>{group.scenario}</code></TableCell>
                <TableCell className={td}>{count(group.trials)}</TableCell>
                <TableCell className={td}><span className={group.outcomes.UNKNOWN ? unknown : undefined}>{outcomes(group.outcomes)}</span></TableCell>
                <TableCell className={td}>{interval(group.completion)}</TableCell>
                <TableCell className={cn(td, group.duplicates > 0 && bad)}>{count(group.duplicates)}</TableCell>
                <TableCell className={td}>{count(group.committedReexecutions)}</TableCell>
                <TableCell className={td}>{count(group.repeatedLlmCalls)}</TableCell>
                {showJournal ? <TableCell className={td}>{count(group.journalReplays ?? 0)}</TableCell> : null}
                <TableCell className={td}>{nullableMs(group.p95CheckpointMs)}</TableCell>
                <TableCell className={td}>{nullableMs(group.p95RecoveryMs)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ScrollTable>
      <div className="flex flex-col gap-3 px-5 pt-4">
        <p className={foot}>
          Counts are totals over the condition's trials. Recovery is crash to resumed operation and depends on the lease length the
          campaign used.
        </p>
        <Provenance provenance="measured" source={campaign.dir} />
      </div>
    </ProvenancePanel>
  );
}

function SimulatedLedger({ campaign }: { campaign: SimulatedCampaign }) {
  return (
    <ProvenancePanel
      id={campaign.dir}
      kind="modelled"
      aria-labelledby={`${campaign.dir}-title`}
      title={<span id={`${campaign.dir}-title`} className="text-[16px]">{campaign.title}</span>}
      meta={<CampaignMeta campaign={campaign} />}
      className="scroll-mt-24 overflow-hidden [&>div]:px-0 [&>div]:pb-4"
    >
      <ScrollTable label={`${campaign.title} model output`}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {["System", "Scenario", "Checkpoint group", "n", "Completed (95% CI)", "Duplicate effects", "Unknown outcomes", "Median repeated ops", "Median elapsed"].map((label) => (
                <TableHead key={label} scope="col" className={th}>{label}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {campaign.groups.map((group) => (
              <TableRow key={`${group.system}-${group.scenario}-${group.checkpointGranularity}`}>
                <TableHead scope="row" className={cn(td, "h-auto font-normal text-foreground")}><code className={code}>{group.system}</code></TableHead>
                <TableCell className={td}><code className={code}>{group.scenario}</code></TableCell>
                <TableCell className={td}>g = {group.checkpointGranularity}</TableCell>
                <TableCell className={td}>{count(group.trials)}</TableCell>
                <TableCell className={td}>{interval(group.completion)}</TableCell>
                <TableCell className={cn(td, group.duplicateEffects > 0 && bad)}>{count(group.duplicateEffects)}</TableCell>
                <TableCell className={td}>{count(group.unknownOutcomes)}</TableCell>
                <TableCell className={td}>{count(group.medianRepeatedOperations)}</TableCell>
                <TableCell className={td}>{ms(group.medianElapsedMs)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </ScrollTable>
      <div className="px-5 pt-4">
        <Provenance provenance="simulated" source={campaign.dir} />
      </div>
    </ProvenancePanel>
  );
}
