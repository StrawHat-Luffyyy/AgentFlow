import { cn } from "@agentflow/ui";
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
        <ol className="m-0 mt-12 list-none border-t border-border p-0">
          {STAGES.map((stage, index) => (
            <li
              key={stage.office}
              className="grid grid-cols-[3rem_minmax(0,1fr)] gap-x-4 gap-y-1 border-b border-border py-5 md:grid-cols-[3.5rem_13rem_minmax(0,1fr)]"
            >
              <span className="type-index pt-0.5">{String(index + 1).padStart(2, "0")}</span>
              <span className={cn("text-[15px] font-medium", stage.office === "PostgreSQL" && "underline decoration-foreground decoration-1 underline-offset-[5px]")}>
                {stage.office}
              </span>
              <span className="type-body col-start-2 text-muted-foreground md:col-start-auto">{stage.note}</span>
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
