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
    <section className="sheet" aria-labelledby="routing-title">
      <h2 id="routing-title" className="sheet-title">
        PostgreSQL decides what runs. The queue only carries the note.
      </h2>
      <ol className="routing">
        {STAGES.map((stage, index) => (
          <li key={stage.office} className="routing-stage">
            <span className="routing-no">{String(index + 1).padStart(2, "0")}</span>
            <span className="routing-office">{stage.office}</span>
            <span className="routing-note">{stage.note}</span>
          </li>
        ))}
      </ol>
      <p className="sheet-foot">
        Queue delivery never authorizes execution: a worker must win the lease in PostgreSQL first, so a lost or repeated
        delivery cannot run a step twice.
      </p>
    </section>
  );
}
