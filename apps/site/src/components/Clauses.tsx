import { ProvenancePanel, cn } from "@agentflow/ui";
import type { ReactNode } from "react";
import { evidence } from "../data.js";
import {
  a0Duplicates,
  a1CheckpointP95Range,
  a1PrimaryTotals,
  measuredCampaign,
  primaryOutcome,
  zeroFailureUpperBound,
  group,
} from "../../evidence/derive.js";
import { count, msRange, pct } from "../lib/format.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";
import { container, foot, section, sectionTitle } from "../lib/ui.js";

interface Clause {
  id: string;
  clause: string;
  condition: string;
  proof: ReactNode;
  sources: string[];
}

export function Clauses() {
  const a1 = a1PrimaryTotals(evidence);
  const a0e5 = a0Duplicates(evidence, "E5");
  const a0e6 = a0Duplicates(evidence, "E6");
  const e6 = primaryOutcome(evidence, "A1", "E6");
  const e7 = primaryOutcome(evidence, "A1", "E7");
  const b0e7 = primaryOutcome(evidence, "B0", "E7");
  const checkpoint = a1CheckpointP95Range(evidence);
  const primary = measuredCampaign(evidence, "real-primary-matrix");
  const upper = zeroFailureUpperBound(group(primary, "A1", "E1"));

  const clauses: Clause[] = [
    {
      id: "committed",
      clause: "A committed step is never run again",
      condition: "Completions carry the lease epoch. After a crash the scheduler re-claims the step at a higher epoch, so a stale worker's commit is refused.",
      proof: (
        <>
          Committed re-executions by A1 across {a1.scenarios.length} fault scenarios, {count(a1.trials)} trials:{" "}
          <Tally value={a1.committedReexecutions} />
        </>
      ),
      sources: [a1.source],
    },
    {
      id: "receiver",
      clause: "A retried write to a cooperating receiver is recorded once",
      condition:
        "The write is declared RECEIVER_IDEMPOTENT_WRITE. The runtime derives one idempotency key from the run, step and effect, and the receiver deduplicates on it.",
      proof: (
        <>
          A1 duplicate effects, same {count(a1.trials)} trials: <Tally value={a1.duplicates} />. With receiver cooperation
          switched off (A0), a crash after the receiver committed duplicated the effect in {a0e5.duplicates} of {a0e5.trials}{" "}
          E5 trials and {a0e6.duplicates} of {a0e6.trials} E6 trials.
        </>
      ),
      sources: [a1.source, a0e5.source],
    },
    {
      id: "unknown",
      clause: "An ambiguous write stops; it is not resent",
      condition:
        "A write to a receiver that cannot deduplicate is UNSAFE_WRITE. After a crash its outcome is UNKNOWN, the run waits for RECONCILIATION, and an operator decides.",
      proof: (
        <>
          A1 on E6 ended {Object.entries(e6.outcomes).map(([status, n]) => `${status} in ${n} of ${e6.trials}`).join(", ")} trials,
          with duplicate effects: <Tally value={e6.duplicates} />
        </>
      ),
      sources: [e6.source],
    },
    {
      id: "approval",
      clause: "A pending approval survives a restart",
      condition: "The run waits in PostgreSQL without holding a worker. The reviewer approves the exact payload hash, with a role the server checks.",
      proof: (
        <>
          API and worker killed while an approval was pending (E7): A1 outcomes{" "}
          {Object.entries(e7.outcomes).map(([status, n]) => `${status} ${n}/${e7.trials}`).join(", ")}, LLM calls repeated{" "}
          <Tally value={e7.repeatedLlmCalls} />, against {count(b0e7.repeatedLlmCalls)} for the volatile B0.
        </>
      ),
      sources: [e7.source],
    },
  ];

  return (
    <section className={section} aria-labelledby="clauses-title">
      <div className={container}>
        <h2 id="clauses-title" className={sectionTitle}>
          What survives a SIGKILL, and the condition attached to each
        </h2>
        <div className="mt-10 grid gap-4 md:grid-cols-2" role="list">
          {clauses.map((item) => (
            <ProvenancePanel key={item.id} kind="measured" role="listitem" className="flex flex-col">
              <h3 className="text-[17px] font-medium leading-snug tracking-tight">{item.clause}</h3>
              <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">{item.condition}</p>
              <p className="mt-4 border-t border-border pt-4 text-[14px] leading-relaxed">{item.proof}</p>
              <div className="mt-4 flex flex-wrap gap-3">
                {item.sources.map((source) => (
                  <Provenance key={source} provenance="measured" source={source} />
                ))}
              </div>
            </ProvenancePanel>
          ))}
        </div>
        <p className={cn(foot, "mt-8")}>
          The price is one checkpoint commit per step: p95 {msRange(checkpoint.min, checkpoint.max)} per condition on local
          PostgreSQL. Each condition ran {primary.trialsPerCondition} times; seeing no failure in{" "}
          {primary.trialsPerCondition} trials bounds the failure rate only below {pct(upper)} (Wilson, 95%). The invariants held in
          every observed trial; that is not a statistical guarantee.
        </p>
      </div>
    </section>
  );
}
