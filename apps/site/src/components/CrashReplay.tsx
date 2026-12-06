import { ProvenancePanel, Tag, cn } from "@agentflow/ui";
import { Check, Clock, RotateCcw, Zap } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { evidence } from "../data.js";
import { primaryOutcome } from "../../evidence/derive.js";
import { count, ms } from "../lib/format.js";
import { CRASH_POINTS, scenarioText } from "../lib/scenarios.js";
import { ordinal } from "../lib/slip.js";
import { Provenance } from "./Provenance.js";
import { Tally } from "./Tally.js";
import { container, foot, section, sectionTitle } from "../lib/ui.js";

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

/** Rows differ by icon and chip text, never by colour alone. */
const STATE_MARK: Record<RowState, { icon: ReactNode; tag: ReactNode }> = {
  done: { icon: <Check className="size-3.5" />, tag: null },
  twice: { icon: <RotateCcw className="size-3.5" />, tag: <Tag>Run twice</Tag> },
  kept: { icon: <Check className="size-3.5" />, tag: <Tag>Kept</Tag> },
  crash: { icon: <Zap className="size-3.5" />, tag: <Tag solid>SIGKILL</Tag> },
  after: { icon: <Check className="size-3.5 opacity-50" />, tag: null },
  unreached: { icon: <Clock className="size-3.5" />, tag: <Tag className="border-dashed bg-transparent">Waiting</Tag> },
};

export function CrashReplay() {
  const [scenario, setScenario] = useState<string>("E5");
  const name = useId();
  const steps = evidence.demo.steps;
  const crash = CRASH_POINTS[scenario]!;
  const crashIndex = steps.findIndex((step) => step.key === crash.step);
  const text = scenarioText(scenario);

  return (
    <section className={section} aria-labelledby="replay-title">
      <div className={container}>
        <h2 id="replay-title" className={sectionTitle}>
          Pick a fault. Compare the volatile copy with the durable one
        </h2>
        <fieldset className="m-0 mt-10 flex flex-wrap gap-2 border-0 p-0">
          <legend className="mb-3 text-xs text-muted-foreground">Fault to inject</legend>
          {SCENARIO_IDS.map((id) => (
            <label
              key={id}
              className={cn(
                "flex cursor-pointer items-center gap-2 rounded-full border px-3.5 py-1.5 text-[13px] transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                scenario === id ? "border-foreground bg-foreground text-background" : "border-border hover:border-border-strong",
              )}
            >
              <input className="sr-only" type="radio" name={name} value={id} checked={scenario === id} onChange={() => setScenario(id)} />
              <span className="font-mono text-xs">{id}</span>
              <span>{scenarioText(id)?.name}</span>
            </label>
          ))}
        </fieldset>
        <p className="mt-5 max-w-3xl text-[14px] leading-relaxed text-muted-foreground" aria-live="polite">
          <strong className="font-medium text-foreground">{scenario}:</strong> {text?.description} SIGKILL lands at{" "}
          <code className="font-mono text-[12.5px] text-foreground">{crash.step}</code>, {crash.boundary}.
        </p>

        <div className="mt-8 grid gap-4 lg:grid-cols-2">
          {(["B0", "A1"] as const).map((kind) => (
            <ReplayCopy key={`${kind}-${scenario}`} kind={kind} scenario={scenario} crashIndex={crashIndex} />
          ))}
        </div>
        <p className={cn(foot, "mt-8")}>
          The step rows illustrate each system's recovery path as README §8 describes it. The figures under each copy are
          measured: every run of that condition in the primary matrix.
        </p>
      </div>
    </section>
  );
}

function ReplayCopy({ kind, scenario, crashIndex }: { kind: CopyKind; scenario: string; crashIndex: number }) {
  const steps = evidence.demo.steps;
  const states = rowStates(kind, scenario, steps.length, crashIndex);
  const outcome = primaryOutcome(evidence, kind, scenario);
  const recoveryText = kind === "A1" ? A1_RECOVERY[scenario] : STATE_TEXT.B0.crash;

  return (
    <ProvenancePanel
      kind="measured"
      aria-label={`${kind} copy`}
      title={<span className="flex items-center gap-2"><code className="font-mono">{kind}</code><span className="font-normal text-muted-foreground">{kind === "B0" ? "Volatile copy" : "Durable copy"}</span></span>}
      actions={kind === "A1" ? <Tag solid>Durable</Tag> : <Tag>Volatile</Tag>}
      className="motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-300"
    >
      <ol className="m-0 list-none p-0">
        {steps.map((step, index) => {
          const state = states[index]!;
          const mark = STATE_MARK[state];
          const detail = state === "crash" ? recoveryText : STATE_TEXT[kind][state];
          return (
            <li
              key={step.key}
              data-state={state}
              className={cn(
                "grid min-h-9 grid-cols-[16px_28px_minmax(0,1fr)_auto] items-center gap-2 border-b border-border py-1.5 text-[13px] last:border-b-0",
                state === "crash" && "-mx-2 rounded-lg border-b-0 bg-muted px-2",
                (state === "after" || state === "unreached") && "text-muted-foreground",
              )}
            >
              <span aria-hidden="true" className="flex">{mark.icon}</span>
              <span className="font-mono text-xs text-muted-foreground tabular-nums">{ordinal(step.position)}</span>
              <span className="min-w-0">
                <code className={cn("block truncate font-mono text-[12.5px]", state === "crash" && "font-semibold")}>{step.key}</code>
                {detail ? <span className="block text-xs leading-snug text-muted-foreground">{detail}</span> : null}
              </span>
              {mark.tag}
            </li>
          );
        })}
      </ol>
      <dl className="m-0 mt-5 grid grid-cols-2 gap-x-4 gap-y-3 border-t border-border pt-4 text-[13px]">
        <div className="col-span-2">
          <dt className="text-xs text-muted-foreground">Outcomes</dt>
          <dd className="m-0 font-mono text-[12.5px]">
            {Object.entries(outcome.outcomes)
              .map(([status, n]) => `${status} ${n}/${outcome.trials}`)
              .join(", ")}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Duplicate effects</dt>
          <dd className="m-0"><Tally value={outcome.duplicates} /></dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">LLM calls repeated per run</dt>
          <dd className="m-0"><Tally value={outcome.repeatedLlmCalls / outcome.trials} /></dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Committed steps re-run</dt>
          <dd className="m-0"><Tally value={outcome.committedReexecutions} /></dd>
        </div>
        {outcome.p95RecoveryMs !== null ? (
          <div>
            <dt className="text-xs text-muted-foreground">p95 crash to resumed step</dt>
            <dd className="m-0 font-mono">{ms(outcome.p95RecoveryMs)}</dd>
          </div>
        ) : null}
      </dl>
      <div className="mt-4">
        <Provenance provenance="measured" source={outcome.source} note={`${count(outcome.trials)} runs`} />
      </div>
    </ProvenancePanel>
  );
}
