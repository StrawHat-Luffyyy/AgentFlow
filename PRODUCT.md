# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Two first readers, weighted equally:

- **Engineers evaluating adoption.** Backend and AI engineers deciding whether to run long-lived agent workflows on AgentFlow. They want the mechanism first (what survives a crash, what is never resent), then a working local setup.
- **Reviewers judging the research.** Examiners, supervisors and paper reviewers checking whether AgentFlow's reliability claims hold against the evidence in `evaluation-results/`.

## Product Purpose

AgentFlow is a durable workflow runtime for AI agents (TypeScript, pnpm monorepo). It sits between an agent and the external world, so that a long-running agent workflow:

- survives process crashes and keeps committed progress;
- does not re-pay for LLM calls whose responses were already journalled;
- keeps human approvals across restarts;
- never blindly resends an ambiguous external write.

PostgreSQL is the single source of truth. Redis/BullMQ is only transport. Success for the public site means:

- an engineer understands the mechanism and can run it locally;
- a reviewer can trace every number on the site to a campaign directory.

## Positioning

AgentFlow does not claim to invent durable execution. Temporal, DBOS and Cadence established it. Its contribution, per README §12, is an engineering investigation of restricted, inspectable durable execution for agents. The README credits four specific points:

1. Measured checkpoint overhead.
2. Explicit receiver idempotency contracts (`RECEIVER_IDEMPOTENT_WRITE`).
3. An `UNKNOWN` / `RECONCILIATION` state for ambiguous writes (`UNSAFE_WRITE`) instead of automatic resends.
4. Approvals that survive abrupt infrastructure failure.

Honest comparison is a commitment:

- **DBOS** is a real SDK compared on a matched common subset. It also showed 0 committed re-executions and 0 duplicates there. A DBOS app that makes each LLM call its own step would also avoid the E2B repeat.
- **C1 (Temporal-style) and C2 (LangGraph-style)** are in-repo reimplementations of the relevant semantics, not the products. C1 is expected to tie A1 under crash faults on this workload.
- Say what each neighbour does better. AgentFlow is a research runtime on a single-machine testbed, not a production cluster product.

## Operating Context

- **Local stack:** Node 24+, pnpm 11.9, Docker for PostgreSQL 17 and Redis 7.
- **Apps:** API (`apps/api`), worker (`apps/worker`), operations dashboard (`apps/web`), and the `agentflow` CLI (`apps/cli`).
- **Evaluation:**
  - a real multi-process runner that injects `SIGKILL` at named execution boundaries and keeps an independent receiver ledger;
  - a DBOS reference runner;
  - a separate seeded simulator.
- **Reference workload:** the nine-step cloud-comparison workflow. It has an approval gate and an idempotent publication.

## Capabilities and Constraints

Capabilities:
- PostgreSQL-authoritative state;
- fenced worker leases (fencing epochs);
- transactional outbox;
- recovery scheduler;
- LLM journal plus content-addressed response cache;
- per-step context minimization;
- run token and cost budgets (`BUDGET_EXCEEDED`);
- durable role-gated approvals;
- OpenTelemetry;
- session and bearer auth with owner-scoped workflows;
- Gemini and Groq adapters plus a deterministic scripted provider.

Constraints:
- **No universal exactly-once claim.** Side-effect safety is a contract with cooperating receivers.
- **Not yet done:** live-provider end-to-end campaigns are deferred, the console's Reconcile action is not covered by the browser smoke tests, and no adapter streams (a mid-stream crash is not a scenario).
- **Extending it:** customers run their own steps on their own workers, with a TypeScript SDK that is not published yet. Only the operator can add tools that a model calls, as plugins.

## Brand Commitments

- The name is **AgentFlow**. A simple wordmark is fine. No logo exists.
- No tagline with superlatives. The voice is sober and evidence-first, with caveats shown next to the claims they qualify.
- Repository link: https://github.com/StrawHat-Luffyyy/AgentFlow, shown in the site header and footer.

## Evidence on Hand

All evidence lives under `evaluation-results/`. Only the campaigns cited in README §9, §10 and §15 count.

Measured (real OS processes, live PostgreSQL and Redis):
- `real-primary-matrix`: B0, B1, A1 across E0–E7, 120 trials, 5 per condition.
- `real-a0-ablation`
- `real-dbos-reference`
- `real-1791004304094-c27bb567`: the acceptance demo.
- `real-demo-audit-20261004`
- `real-tool-research`: the multi-call workload (one step, five LLM calls), 120 scripted trials. With a crash after call 3 is journalled (E2B), A1 and C1 repeat 0 calls, while C1-step, C2, DBOS and A1-nojournal repeat 3. The gap comes from journal granularity (C1 and C1-step differ only in that), not from a capability the others lack.

Simulated (seeded model, not runtime evidence):
- `e5-safety-1000`
- `granularity-ablation`

Rules for using it:
- Measured and simulated results are always labelled separately and never conflated.
- Five trials per condition bound failure rates only loosely (Wilson 95% upper bound ≈ 43% for 0/5).
- Token counts from the scripted provider are estimates.
- There are no customers, testimonials, pricing or deployment claims. None may be invented. The licence is Apache-2.0.

## Product Principles

1. Every number traces to a campaign directory.
2. Caveats travel with claims, not in footnotes.
3. Show the mechanism working before asserting what it guarantees.
4. Credit prior systems by name and state where they are stronger.
5. Ambiguity is surfaced (`UNKNOWN`), never papered over. The site's tone follows the runtime's.
