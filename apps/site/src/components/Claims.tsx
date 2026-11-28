import { Link } from "react-router";
import { evidence } from "../data.js";
import { dbosTotals, measuredCampaign, simulatedTrials } from "../../evidence/derive.js";
import { count } from "../lib/format.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";

export function Claims() {
  const dbos = dbosTotals(evidence);
  const sweep = simulatedTrials(evidence, "e5-safety-1000");
  const granularity = simulatedTrials(evidence, "granularity-ablation");
  const primary = measuredCampaign(evidence, "real-primary-matrix");

  return (
    <section className="sheet sheet--claims" aria-labelledby="claims-title">
      <h2 id="claims-title" className="sheet-title">
        What AgentFlow does not claim.
      </h2>
      <ul className="claims">
        <li>
          <h3>It did not invent durable execution.</h3>
          <p>
            Temporal, DBOS and Cadence established it. AgentFlow is a research runtime that studies restricted, inspectable
            durable execution for agents, on a single-machine testbed, not a production cluster product.
          </p>
        </li>
        <li>
          <h3>No exactly-once delivery over arbitrary networks.</h3>
          <p>
            Side-effect safety is a contract. A receiver that deduplicates on the idempotency key records a retried write
            once; anything else stops at <code>UNKNOWN</code> and waits for a person.
          </p>
        </li>
        <li>
          <h3>DBOS does as well on the common subset.</h3>
          <p>
            Across {count(dbos.trials)} DBOS trials ({dbos.scenarios.join(", ")}): committed steps re-run{" "}
            <Tally value={dbos.committedReexecutions} />, duplicate effects <Tally value={dbos.duplicates} />. A DBOS
            application that makes each LLM call its own step would also avoid the repeat after a journalled response.
          </p>
          <Provenance provenance="measured" source={dbos.source} />
        </li>
        <li>
          <h3>C1 and C2 are not Temporal and LangGraph.</h3>
          <p>
            They are in-repo reimplementations of the relevant semantics, untuned by those projects' maintainers. C1 records
            every LLM call and ties AgentFlow on the reference workflow.
          </p>
        </li>
        <li>
          <h3>Small samples, scripted tokens.</h3>
          <p>
            Real campaigns ran {primary.trialsPerCondition} trials per condition. Token counts come from a scripted provider
            and are word-count estimates, not billed usage. No live-provider campaign has been run.
          </p>
        </li>
        <li>
          <h3>The large numbers are modelled.</h3>
          <p>
            The {count(sweep.trials)}-trial E5 sweep and the {count(granularity.trials)}-trial granularity study come from a
            seeded simulator. They explore design trade-offs and are not evidence about the runtime.
          </p>
          <Provenance provenance="simulated" source={sweep.source} />
        </li>
      </ul>
      <div className="slip-actions">
        <Link className="field-button field-button--primary" to="/evidence">
          Read every campaign
        </Link>
        <Link className="field-button" to="/docs#run-locally">
          Run it locally
        </Link>
      </div>
    </section>
  );
}
