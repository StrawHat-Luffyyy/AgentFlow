import { useId, useState, type CSSProperties } from "react";
import { evidence } from "../data.js";
import { primaryOutcome } from "../../evidence/derive.js";
import { count, ms } from "../lib/format.js";
import { CRASH_POINTS, scenarioText } from "../lib/scenarios.js";
import { ordinal } from "../lib/slip.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";

type CopyKind = "B0" | "A1";
type RowState = "done" | "twice" | "kept" | "crash" | "after" | "unreached";

const SCENARIO_IDS = Object.keys(CRASH_POINTS);

/** What happens to the crashed step under A1, per scenario (README §7–8). */
const A1_RECOVERY: Record<string, string> = {
  E1: "re-claimed by a new worker at the next epoch",
  E2: "re-claimed; the un-journalled call is made again",
  E5: "re-sent with the same key; the receiver returns its existing receipt",
  E6: "stopped at UNKNOWN, waiting for reconciliation; not resent",
  E7: "approval kept in PostgreSQL; decided after the restart",
};

function rowStates(kind: CopyKind, scenario: string, stepCount: number, crashIndex: number): RowState[] {
  return Array.from({ length: stepCount }, (_, index) => {
    if (index < crashIndex) return kind === "B0" ? "twice" : "kept";
    if (index === crashIndex) return "crash";
    if (kind === "A1" && scenario === "E6") return "unreached";
    return "after";
  });
}

const STATE_TEXT: Record<CopyKind, Record<RowState, string>> = {
  B0: { done: "run", twice: "run, lost, run again", kept: "", crash: "killed; restarted from step 01", after: "run", unreached: "" },
  A1: { done: "run", twice: "", kept: "committed; kept", crash: "", after: "run", unreached: "not reached" },
};

export function CrashReplay() {
  const [scenario, setScenario] = useState<string>("E5");
  const name = useId();
  const steps = evidence.demo.steps;
  const crash = CRASH_POINTS[scenario]!;
  const crashIndex = steps.findIndex((step) => step.key === crash.step);
  const text = scenarioText(scenario);

  return (
    <section className="sheet sheet--replay" aria-labelledby="replay-title">
      <h2 id="replay-title" className="sheet-title">
        Pick a fault. Compare the volatile copy with the durable one.
      </h2>
      <fieldset className="fault-picker">
        <legend>Fault to inject</legend>
        {SCENARIO_IDS.map((id) => (
          <label key={id} className="fault-option">
            <input type="radio" name={name} value={id} checked={scenario === id} onChange={() => setScenario(id)} />
            <span className="fault-box" aria-hidden="true" />
            <span className="fault-id">{id}</span>
            <span className="fault-name">{scenarioText(id)?.name}</span>
          </label>
        ))}
      </fieldset>
      <p className="replay-description" aria-live="polite">
        <strong>{scenario}:</strong> {text?.description} SIGKILL lands at <code>{crash.step}</code>, {crash.boundary}.
      </p>

      <div className="replay-copies">
        {(["B0", "A1"] as const).map((kind) => (
          <ReplayCopy key={`${kind}-${scenario}`} kind={kind} scenario={scenario} crashIndex={crashIndex} />
        ))}
      </div>
      <p className="sheet-foot">
        The step rows illustrate each system's recovery path as README §8 describes it. The figures under each copy are
        measured: every run of that condition in the primary matrix.
      </p>
    </section>
  );
}

function ReplayCopy({ kind, scenario, crashIndex }: { kind: CopyKind; scenario: string; crashIndex: number }) {
  const steps = evidence.demo.steps;
  const states = rowStates(kind, scenario, steps.length, crashIndex);
  const outcome = primaryOutcome(evidence, kind, scenario);
  const recoveryText = kind === "A1" ? A1_RECOVERY[scenario] : STATE_TEXT.B0.crash;

  return (
    <article className={`copy copy--${kind}`} aria-label={`${kind} copy`}>
      <header className="copy-head">
        <code className="copy-system">{kind}</code>
        <span className="copy-stamp">{kind === "B0" ? "Volatile copy" : "Durable copy"}</span>
      </header>
      <ol className="copy-rows">
        {steps.map((step, index) => {
          const state = states[index]!;
          return (
            <li key={step.key} className={`copy-row copy-row--${state}`} style={{ "--row": index } as CSSProperties}>
              <span className="copy-ordinal">{ordinal(step.position)}</span>
              <code className="copy-step">{step.key}</code>
              <span className="copy-state">{state === "crash" ? recoveryText : STATE_TEXT[kind][state]}</span>
            </li>
          );
        })}
      </ol>
      <dl className="copy-measured">
        <div>
          <dt>Outcomes</dt>
          <dd>
            {Object.entries(outcome.outcomes)
              .map(([status, n]) => `${status} ${n}/${outcome.trials}`)
              .join(", ")}
          </dd>
        </div>
        <div>
          <dt>Duplicate effects</dt>
          <dd>
            <Tally value={outcome.duplicates} />
          </dd>
        </div>
        <div>
          <dt>LLM calls repeated per run</dt>
          <dd>
            <Tally value={outcome.repeatedLlmCalls / outcome.trials} />
          </dd>
        </div>
        <div>
          <dt>Committed steps re-run</dt>
          <dd>
            <Tally value={outcome.committedReexecutions} />
          </dd>
        </div>
        {outcome.p95RecoveryMs !== null ? (
          <div>
            <dt>p95 crash to resumed step</dt>
            <dd>{ms(outcome.p95RecoveryMs)}</dd>
          </div>
        ) : null}
      </dl>
      <Provenance provenance="measured" source={outcome.source} note={`${count(outcome.trials)} runs`} />
    </article>
  );
}
