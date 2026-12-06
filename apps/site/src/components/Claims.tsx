import { Button, ProvenancePanel, cn } from "@agentflow/ui";
import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { evidence } from "../data.js";
import { dbosTotals, measuredCampaign, simulatedTrials } from "../../evidence/derive.js";
import { count } from "../lib/format.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";
import { container, proseCard, section, sectionTitle } from "../lib/ui.js";

const claimTitle = "text-[15px] font-medium leading-snug tracking-tight";
const claimBody = "mt-2 text-[13px] leading-relaxed text-muted-foreground";
const inlineCode = "font-mono text-[12px] text-foreground";

function Prose({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className={proseCard}>
      <h3 className={claimTitle}>{title}</h3>
      <p className={claimBody}>{children}</p>
    </li>
  );
}

export function Claims() {
  const dbos = dbosTotals(evidence);
  const sweep = simulatedTrials(evidence, "e5-safety-1000");
  const granularity = simulatedTrials(evidence, "granularity-ablation");
  const primary = measuredCampaign(evidence, "real-primary-matrix");

  return (
    <section className={section} aria-labelledby="claims-title">
      <div className={container}>
        <h2 id="claims-title" className={sectionTitle}>
          What AgentFlow does not claim
        </h2>
        <ul className="m-0 mt-10 grid list-none gap-3 p-0 md:grid-cols-2 lg:grid-cols-3">
          <Prose title="It did not invent durable execution">
            Temporal, DBOS and Cadence established it. AgentFlow is a research runtime that studies restricted, inspectable
            durable execution for agents, on a single-machine testbed, not a production cluster product.
          </Prose>
          <Prose title="No exactly-once delivery over arbitrary networks">
            Side-effect safety is a contract. A receiver that deduplicates on the idempotency key records a retried write once;
            anything else stops at <code className={inlineCode}>UNKNOWN</code> and waits for a person.
          </Prose>
          <li>
            <ProvenancePanel kind="measured" className="h-full [&>div]:p-5">
              <h3 className={claimTitle}>DBOS does as well on the common subset</h3>
              <p className={claimBody}>
                Across {count(dbos.trials)} DBOS trials ({dbos.scenarios.join(", ")}): committed steps re-run{" "}
                <Tally value={dbos.committedReexecutions} />, duplicate effects <Tally value={dbos.duplicates} />. A DBOS
                application that makes each LLM call its own step would also avoid the repeat after a journalled response.
              </p>
              <div className="mt-4"><Provenance provenance="measured" source={dbos.source} /></div>
            </ProvenancePanel>
          </li>
          <Prose title="C1 and C2 are not Temporal and LangGraph">
            They are in-repo reimplementations of the relevant semantics, untuned by those projects' maintainers. C1 records every
            LLM call and ties AgentFlow on the reference workflow.
          </Prose>
          <Prose title="Small samples, scripted tokens">
            Real campaigns ran {primary.trialsPerCondition} trials per condition. Token counts come from a scripted provider and
            are word-count estimates, not billed usage. No live-provider campaign has been run.
          </Prose>
          <li>
            <ProvenancePanel kind="modelled" title="The large numbers are modelled" className="h-full">
              <p className={cn(claimBody, "mt-0")}>
                The {count(sweep.trials)}-trial E5 sweep and the {count(granularity.trials)}-trial granularity study come from a
                seeded simulator. They explore design trade-offs and are not evidence about the runtime.
              </p>
              <div className="mt-4"><Provenance provenance="simulated" source={sweep.source} /></div>
            </ProvenancePanel>
          </li>
        </ul>
        <div className="mt-12 flex flex-wrap items-center gap-3">
          <Button asChild className="h-9 rounded-lg px-4 shadow-none">
            <Link to="/evidence">Read every campaign <ArrowRight aria-hidden="true" /></Link>
          </Button>
          <Button asChild variant="outline" className="h-9 rounded-lg px-4 shadow-none">
            <Link to="/docs#run-locally">Run it locally</Link>
          </Button>
        </div>
      </div>
    </section>
  );
}
