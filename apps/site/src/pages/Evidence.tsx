import { evidence } from "../data.js";
import type { MeasuredCampaign, SimulatedCampaign } from "../../evidence/schema.js";
import { measuredTrials } from "../../evidence/derive.js";
import { Provenance } from "../components/Provenance.js";
import { campaignUrl, count, interval, ms, outcomes, shortRevision } from "../lib/format.js";
import { SCENARIOS, SYSTEMS } from "../lib/scenarios.js";

const nullableMs = (value: number | null) => (value === null ? "–" : ms(value));

export function Evidence() {
  const measured = evidence.measured;
  const simulated = evidence.simulated;

  return (
    <div className="ledger-page">
      <header className="ledger-intro sheet">
        <h1 className="form-title form-title--small">Evidence ledger</h1>
        <p className="form-lede">
          Every campaign the README cites, read from its <code>summary.json</code> and <code>manifest.json</code> when this
          site was built. Measured campaigns ran real API, worker and baseline processes against PostgreSQL and Redis, with
          SIGKILL at named boundaries and an independent receiver ledger: {count(measuredTrials(evidence))} trials, plus two
          demo runs. The seeded simulator is a model and sits in its own section below.
        </p>
        <nav className="ledger-index" aria-label="Campaigns">
          {[...measured, ...simulated].map((campaign) => (
            <a key={campaign.dir} href={`#${campaign.dir}`} className={`ledger-index-item ledger-index-item--${campaign.provenance}`}>
              {campaign.title}
            </a>
          ))}
          <a href="#scenarios">Scenarios and systems</a>
          <a href="#limitations">Limitations</a>
        </nav>
      </header>

      <section aria-labelledby="measured-title" className="ledger-section">
        <h2 id="measured-title" className="section-title">
          Measured: real processes, real crashes.
        </h2>
        {measured.map((campaign) => (
          <MeasuredLedger key={campaign.dir} campaign={campaign} />
        ))}
      </section>

      <section aria-labelledby="simulated-title" className="ledger-section ledger-section--simulated">
        <h2 id="simulated-title" className="section-title">
          Modelled: the seeded simulator, not the runtime.
        </h2>
        <p className="section-lede">
          The simulator's latencies are fixed per-operation constants plus a sampled checkpoint cost, and its receiver behaviour
          is written into the model. It is deterministic for these conditions, so its trial counts add no statistical evidence
          about the real runtime.
        </p>
        {simulated.map((campaign) => (
          <SimulatedLedger key={campaign.dir} campaign={campaign} />
        ))}
      </section>

      <section id="scenarios" aria-labelledby="glossary-title" className="sheet">
        <h2 id="glossary-title" className="sheet-title">
          Scenarios and systems.
        </h2>
        <div className="glossary">
          <dl>
            {SCENARIOS.map((scenario) => (
              <div key={scenario.id}>
                <dt>
                  <code>{scenario.id}</code> {scenario.name}
                </dt>
                <dd>{scenario.description}</dd>
              </div>
            ))}
          </dl>
          <dl>
            {SYSTEMS.map((system) => (
              <div key={system.id}>
                <dt>
                  <code>{system.id}</code>
                </dt>
                <dd>{system.description}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section id="limitations" aria-labelledby="limits-title" className="sheet">
        <h2 id="limits-title" className="sheet-title">
          Limitations and threats to validity.
        </h2>
        <ul className="limits">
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
      </section>
    </div>
  );
}

function CampaignHead({ campaign }: { campaign: MeasuredCampaign | SimulatedCampaign }) {
  return (
    <header className="ledger-head">
      <h3 id={`${campaign.dir}-title`} className="ledger-title">
        {campaign.title}
      </h3>
      <dl className="ledger-meta">
        <div>
          <dt>Directory</dt>
          <dd>
            <a href={campaignUrl(campaign.dir)} rel="noreferrer">
              <code>{campaign.dir}</code>
            </a>
          </dd>
        </div>
        {campaign.provenance === "measured" ? (
          <>
            <div>
              <dt>Source</dt>
              <dd>
                <code>{shortRevision(campaign.sourceRevision)}</code>
                {campaign.dirtyTree ? " plus uncommitted changes (diff hash in manifest)" : ""}
              </dd>
            </div>
            <div>
              <dt>Workload</dt>
              <dd>
                {campaign.workload}, {campaign.provider} provider
              </dd>
            </div>
          </>
        ) : (
          <div>
            <dt>Experiment</dt>
            <dd>
              <code>{campaign.experimentId}</code>
            </dd>
          </div>
        )}
        <div>
          <dt>Trials per condition</dt>
          <dd>{count(campaign.trialsPerCondition)}</dd>
        </div>
      </dl>
    </header>
  );
}

function MeasuredLedger({ campaign }: { campaign: MeasuredCampaign }) {
  const showJournal = campaign.groups.some((group) => group.journalReplays !== undefined);
  return (
    <article id={campaign.dir} className="ledger ledger--measured" aria-labelledby={`${campaign.dir}-title`}>
      <CampaignHead campaign={campaign} />
      <div className="ledger-scroll" tabIndex={0} role="region" aria-label={`${campaign.title} results`}>
        <table className="ledger-table">
          <thead>
            <tr>
              <th scope="col">System</th>
              <th scope="col">Scenario</th>
              <th scope="col">n</th>
              <th scope="col">Outcomes</th>
              <th scope="col">Completed (95% CI)</th>
              <th scope="col">Duplicate effects</th>
              <th scope="col">Committed re-runs</th>
              <th scope="col">LLM calls repeated</th>
              {showJournal ? <th scope="col">Journal replays</th> : null}
              <th scope="col">p95 checkpoint</th>
              <th scope="col">p95 recovery</th>
            </tr>
          </thead>
          <tbody>
            {campaign.groups.map((group) => (
              <tr key={`${group.system}-${group.scenario}`}>
                <th scope="row">
                  <code>{group.system}</code>
                </th>
                <td>
                  <code>{group.scenario}</code>
                </td>
                <td>{count(group.trials)}</td>
                <td className={group.outcomes.UNKNOWN ? "cell-unknown" : undefined}>{outcomes(group.outcomes)}</td>
                <td>{interval(group.completion)}</td>
                <td className={group.duplicates > 0 ? "cell-bad" : undefined}>{count(group.duplicates)}</td>
                <td>{count(group.committedReexecutions)}</td>
                <td>{count(group.repeatedLlmCalls)}</td>
                {showJournal ? <td>{count(group.journalReplays ?? 0)}</td> : null}
                <td>{nullableMs(group.p95CheckpointMs)}</td>
                <td>{nullableMs(group.p95RecoveryMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="ledger-note">
        Counts are totals over the condition's trials. Recovery is crash to resumed operation and depends on the lease length
        the campaign used.
      </p>
      <Provenance provenance="measured" source={campaign.dir} />
    </article>
  );
}

function SimulatedLedger({ campaign }: { campaign: SimulatedCampaign }) {
  return (
    <article id={campaign.dir} className="ledger ledger--simulated" aria-labelledby={`${campaign.dir}-title`}>
      <span className="model-stamp" aria-hidden="true">
        Model output
      </span>
      <CampaignHead campaign={campaign} />
      <div className="ledger-scroll" tabIndex={0} role="region" aria-label={`${campaign.title} model output`}>
        <table className="ledger-table">
          <thead>
            <tr>
              <th scope="col">System</th>
              <th scope="col">Scenario</th>
              <th scope="col">Checkpoint group</th>
              <th scope="col">n</th>
              <th scope="col">Completed (95% CI)</th>
              <th scope="col">Duplicate effects</th>
              <th scope="col">Unknown outcomes</th>
              <th scope="col">Median repeated ops</th>
              <th scope="col">Median elapsed</th>
            </tr>
          </thead>
          <tbody>
            {campaign.groups.map((group) => (
              <tr key={`${group.system}-${group.scenario}-${group.checkpointGranularity}`}>
                <th scope="row">
                  <code>{group.system}</code>
                </th>
                <td>
                  <code>{group.scenario}</code>
                </td>
                <td>g = {group.checkpointGranularity}</td>
                <td>{count(group.trials)}</td>
                <td>{interval(group.completion)}</td>
                <td className={group.duplicateEffects > 0 ? "cell-bad" : undefined}>{count(group.duplicateEffects)}</td>
                <td>{count(group.unknownOutcomes)}</td>
                <td>{count(group.medianRepeatedOperations)}</td>
                <td>{ms(group.medianElapsedMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Provenance provenance="simulated" source={campaign.dir} />
    </article>
  );
}
