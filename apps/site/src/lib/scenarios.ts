// Fault scenarios as README §8 defines them. Text only: every count shown beside them is read from evidence.

export interface ScenarioText {
  id: string;
  name: string;
  description: string;
}

export const SCENARIOS: ScenarioText[] = [
  { id: "E0", name: "No fault", description: "Baseline overhead and checkpoint latency." },
  { id: "E1", name: "Crash before a step", description: "Worker killed before step 6 (analyze-features), after five committed steps." },
  {
    id: "E2",
    name: "Crash before the journal",
    description:
      "Worker killed after the analyze-features provider response, before AgentFlow journals it. The call is necessarily repeated: the window between receiving a response and persisting it.",
  },
  {
    id: "E2B",
    name: "Crash after the journal",
    description:
      "Worker killed after the response is committed to the LLM journal but before the step checkpoint. AgentFlow replays it with no provider call; systems without a per-call journal hold it only in memory.",
  },
  { id: "E3", name: "Transient provider error", description: "Injected 503 on analyze-pricing: two failures, then success." },
  { id: "E4", name: "Read timeout", description: "A 50 ms read timeout on search-azure." },
  { id: "E5", name: "Remote success, local crash", description: "Worker killed after the receiver committed the publication, before the step checkpoint." },
  { id: "E6", name: "Same crash, unsafe receiver", description: "As E5, but the publication is declared UNSAFE_WRITE: the receiver cannot deduplicate." },
  { id: "E7", name: "Restart during approval", description: "API and worker killed and restarted while an approval is pending." },
  { id: "E8", name: "Rate limiting", description: "HTTP 429 on the first two analyze-pricing calls, then retries." },
  { id: "R1", name: "Repeated runs", description: "Identical fault-free runs, measuring the version-scoped response cache. Never mixed with fault results." },
  { id: "DEMO", name: "Acceptance demo", description: "One run with two crash boundaries and a pending approval surviving API and worker termination." },
];

export const scenarioText = (id: string) => SCENARIOS.find((scenario) => scenario.id === id);

export interface SystemText {
  id: string;
  description: string;
}

export const SYSTEMS: SystemText[] = [
  { id: "B0", description: "Volatile baseline: an in-memory agent loop. A crash restarts it from step 1; writes are not idempotent." },
  { id: "B1", description: "Volatile baseline with a stable receiver key, isolating receiver deduplication from checkpoint recovery." },
  { id: "A0", description: "AgentFlow with receiver cooperation switched off by an evaluation-only adapter (UNSAFE_WRITE)." },
  { id: "A1", description: "AgentFlow as shipped: PostgreSQL checkpoints, LLM journal, receiver idempotency contracts." },
  { id: "DBOS", description: "The DBOS TypeScript SDK on a matched common subset, against its own PostgreSQL database." },
  { id: "C1", description: "Temporal-style, in-repo: every step and every LLM call is a recorded activity. Not the Temporal product." },
  { id: "C1-step", description: "C1 with the whole agent loop inside one activity. Differs from C1 only in journal granularity." },
  { id: "C2", description: "LangGraph-style, in-repo: a full-state checkpoint after each node. Not the LangGraph product." },
  { id: "A1-nojournal", description: "A1 with LLM journal replay and the response cache switched off, to isolate the journal." },
];

/** Where the replay draws the SIGKILL, by scenario, on the nine-step reference workflow. */
export const CRASH_POINTS: Record<string, { step: string; boundary: string }> = {
  E1: { step: "analyze-features", boundary: "before the step runs" },
  E2: { step: "analyze-features", boundary: "after the provider responds, before it is journalled" },
  E5: { step: "publish-report", boundary: "after the receiver commits" },
  E6: { step: "publish-report", boundary: "after an unsafe receiver commits" },
  E7: { step: "approve-publication", boundary: "API and worker, while the approval is pending" },
};
