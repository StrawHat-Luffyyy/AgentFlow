import { cn } from "@agentflow/ui";
import { ArrowRight } from "lucide-react";
import { container, foot, section, sectionTitle } from "../lib/ui.js";

// The execution pipeline (README §1 and §3), drawn as the routing slip an item travels on.
// The order is the information here, so the stages keep their numbers.
const STAGES = [
  {
    office: "API",
    note: "Authenticates the caller and writes the run in one short transaction.",
  },
  {
    office: "PostgreSQL",
    note: "Holds runs, steps, attempts, checkpoints, approvals and the outbox. The only source of truth.",
  },
  {
    office: "Redis / BullMQ",
    note: "Carries a reference to the operation and nothing more. A flushed queue is rebuilt from PostgreSQL.",
  },
  {
    office: "Worker",
    note: "Re-checks eligibility in PostgreSQL and claims a time-bounded lease stamped with a fencing epoch.",
  },
  {
    office: "Harness",
    note: "Calls the provider or tool. Each accepted LLM response is journalled in its own short transaction.",
  },
  {
    office: "Commit",
    note: "Result, attempt, checkpoint, successor and outbox row land in one transaction. A stale epoch is refused.",
  },
] as const;

export function RoutingSlip() {
  return (
    <section className={section} aria-labelledby="routing-title">
      <div className={container}>
        <h2 id="routing-title" className={sectionTitle}>
          PostgreSQL decides what runs. The queue only carries the note
        </h2>
        <ol className="m-0 mt-10 grid list-none gap-3 p-0 sm:grid-cols-2 lg:grid-cols-3">
          {STAGES.map((stage, index) => (
            <li key={stage.office} className="relative flex flex-col gap-2 rounded-xl bg-muted/50 p-5">
              <span className="flex items-center justify-between">
                <span className="font-mono text-xs text-muted-foreground tabular-nums">{String(index + 1).padStart(2, "0")}</span>
                {index < STAGES.length - 1 ? <ArrowRight className="size-3.5 text-border-strong" aria-hidden="true" /> : null}
              </span>
              <span className={cn("text-[15px] font-medium tracking-tight", stage.office === "PostgreSQL" && "underline decoration-foreground decoration-2 underline-offset-[6px]")}>
                {stage.office}
              </span>
              <span className="text-[13px] leading-relaxed text-muted-foreground">{stage.note}</span>
            </li>
          ))}
        </ol>
        <p className={cn(foot, "mt-8")}>
          Queue delivery never authorizes execution: a worker must win the lease in PostgreSQL first, so a lost or repeated
          delivery cannot run a step twice.
        </p>
      </div>
    </section>
  );
}
