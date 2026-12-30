# AgentFlow — Durable Workflow Runtime for AI Agents

AgentFlow is a model-agnostic runtime that executes, persists, monitors, and controls AI-agent workflows. It provides an execution layer between an AI agent and external systems (tools, APIs, human reviewers), ensuring that long-running agent workflows survive process crashes, preserve committed progress, enforce human-in-the-loop approvals, and avoid duplicate side effects upon restart. Workflows are composed from its built-in step kinds and handlers; adding a new handler or tool means changing the repository (see [Limitations](#11-limitations)).

The runtime is implemented in TypeScript with an Express control API, PostgreSQL-authoritative state, BullMQ/Redis transport, worker lease fencing, outbox dispatching, and a React operations dashboard.

---

## 1. Overview

### What AgentFlow Is
AgentFlow sits between an AI agent and the external world. While the agent reasons and decides what actions to take, AgentFlow is responsible for making workflow execution reliable, observable, recoverable, and controllable.

```text
                    ┌─────────────────────────┐
                    │       AI AGENT          │
                    │   reasoning & planning  │
                    └────────────┬────────────┘
                                 │
                                 ▼
                    ┌─────────────────────────┐
                    │       AGENTFLOW         │
                    │   EXECUTE • REMEMBER    │
                    │        • CONTROL        │
                    └────────────┬────────────┘
                                 │
                         ┌───────┴───────┐
                         ▼               ▼
                      TOOLS            APIS
```

### The Problem It Solves
Ordinary agent loops execute in volatile process memory. When a worker process crashes, times out, or reboots:
- **Lost Progress:** The entire execution context is lost, forcing the agent to restart from scratch.
- **Repeated Inference Costs:** Expensive, multi-turn LLM calls that already succeeded must be re-run, multiplying latency and token charges.
- **Duplicate Side Effects:** An unacknowledged external write (e.g. sending a payment or publishing a report) leaves the system uncertain whether the action occurred. Volatile restarts blindly resend, causing double-execution.
- **Ephemeral Approvals:** Pausing for human review leaves workers blocked in memory, and an API/worker restart loses the approval gate.

### Architecture in One Pipeline
AgentFlow decouples workflow control, queue transport, and worker execution through transactional PostgreSQL boundaries:

```text
Client / CLI / Dashboard
    ↓ HTTP (Bearer Auth & Session Cookies)
Express API
    ↓ short database transaction
PostgreSQL (runs, operations, checkpoints, outbox)
    ↓ asynchronous dispatcher
BullMQ / Redis
    ↓ operation reference
Worker → PostgreSQL eligibility check and fenced lease claim
    ↓ harness → normalized provider / tool boundary
Atomic result + attempt + operation + checkpoint + successor + outbox
```

---

## 2. Key Capabilities

- **Durable PostgreSQL State:** PostgreSQL is the authoritative state store. Workflow definitions, runs, steps, attempts, checkpoints, approvals, and execution history are persisted in ACID relational tables. Queue delivery alone never authorizes execution.
- **Atomic Operation Checkpoints:** Every operation commit atomically updates step status, stores input/output snapshots, records execution attempts, and queues successor dispatches in an outbox transaction.
- **Worker Leases & Fencing Epochs:** Workers claim execution through time-bounded database leases (`claim_expires_at`) renewed via heartbeats. Fencing epochs ensure that completions from stale or partition-delayed workers are rejected.
- **Recovery Scheduler:** A background API scheduler continuously scans for expired worker leases, due retries, and timed-out runs, reclaiming abandoned steps and rebuilding missing queue deliveries.
- **Retries, Backoff & Deadlines:** Structured error classification distinguishes `TRANSIENT`, `PERMANENT`, and `TIMEOUT` failures; ambiguous external writes are handled separately as `UNKNOWN`. Transient errors follow exponential backoff with jitter; whole-run deadlines enforce hard bounds. The deadline does not run while an approval is pending; it does while a run waits for reconciliation. Agent tool calls are stopped after 30 s unless the tool sets its own `timeoutMs`, and a worker that loses its lease stops the work in progress.
- **Durable Approvals:** First-class human-in-the-loop gates persist suspended workflow runs in `WAITING` state without consuming worker processes. Pending approvals survive full API and worker restarts and enforce role-gated reviewer permissions (`research-reviewer`).
- **Idempotent Side Effects:** Dedicated `RECEIVER_IDEMPOTENT_WRITE` contracts derive deterministic idempotency keys from the workflow envelope, enabling cooperating external receivers to deduplicate retried side effects upon crash recovery.
- **UNKNOWN & Reconciliation:** For unsupported receivers (`UNSAFE_WRITE`), ambiguous post-crash outcomes are safely transitioned to `UNKNOWN` with a `RECONCILIATION` wait reason, preventing dangerous automated duplicate dispatches.
- **Provider Abstraction:** The harness layer decouples workflow logic from provider-specific wire schemas. AgentFlow ships two production LLM adapters with different wire formats: Google Gemini (`gemini-3.5-flash` via `@google/genai`) and Groq (OpenAI-compatible Chat Completions over plain `fetch`, default `openai/gpt-oss-120b`). Both have tool calling and structured schemas, normalize into the same response and usage shape, and sit behind the same harness-enforced tool allowlist. A deterministic scripted provider is kept for reproducible benchmark evaluation.
- **LLM Journal & Response Cache:** Every accepted LLM response is committed in its own short fenced transaction (`harness_operations` + `provider_calls`) before the step checkpoint. A crashed or retried attempt replays it with zero provider calls (journal replay). The same table doubles as a content-addressed response cache keyed by the v2 request hash, which covers provider, adapter version, model, prompt, tool names, versions and schemas, and sampling parameters. A workflow version's `cacheScope` controls reuse:
  - `run` (the default): identical requests within one run.
  - `version` (opt-in): identical requests across runs of the same immutable version.
  - `off`: no reuse.

  Cache hits make no provider call and record their saved tokens in `harness_replays` with source `CACHE_RUN`/`CACHE_VERSION`, apart from journal replays (`JOURNAL`) and from billed `usage_records`. `GET /runs/:id/usage` reports both, plus per-operation hit/miss counts.
- **Per-Step Context Minimization:** An AGENT step may declare `inputs`: dot-paths into the state object flowing between steps (for example `sourceSet` or `request.assumptions`). The prompt then carries only those paths, with their nesting kept. Omitting `inputs` keeps the full accumulated state, the pre-v2 behaviour.
  - **Definition time:** each path's root is checked against the statically known output keys of upstream handlers. The arbitrary run input can only be checked at runtime.
  - **Runtime:** a missing root fails the step permanently (`DECLARED_INPUT_MISSING`), and a missing nested field is omitted.
  - **Outputs:** the step output still carries the full state; only what the model sees is narrowed.
  - **Reference workflow:** in `minimal` context (now the default for the dashboard's reference workflow), both analysis steps declare `["sourceSet", "request.assumptions"]`. `analyze-features` no longer receives the pricing analysis, and neither prompt carries the per-run `publicationTarget`, so `version`-scoped cache hits become possible across runs.
  - **Versioning:** changing the reference definition registers a new immutable workflow version instead of failing.
  - **Evaluation:** `--context full|minimal` on the real runner. The default `full` reproduces the cited campaigns' prompts. `minimal` gives every system (AgentFlow and the baselines) the same projected prompt.
- **Run Token & Cost Budgets:** `POST /runs` (and `agentflow runs start --max-tokens / --max-cost-usd`, plus the dashboard's New run form) accepts `maxTokens` (billed input + output tokens) and `maxCostUsd`.
  - **Enforcement:** both are enforced from persisted `usage_records`, under the lease fence, before every real provider call and after every billed response. Journal replays and cache hits make no call, so they consume no budget.
  - **Breach:** the run moves to the terminal lifecycle `BUDGET_EXCEEDED` with a `RUN_BUDGET_EXCEEDED` history event (phase, tokens/cost used, limits, unreported calls). The current attempt fails `PERMANENT`, and later steps never run. `agentflow runs watch` exits **15**.
  - **Boundary semantics:** before a call, a run at its limit stops; after a response, only usage *above* the limit stops it.
  - **Prices:** cost budgets use operator-configured prices (`AGENTFLOW_MODEL_PRICES`, USD per 1M tokens per `provider/model`). The relevant prices are snapshotted on the run at creation. A run whose workflow uses an unpriced model is refused (409). AgentFlow ships no prices.
- **Observability:** Native OpenTelemetry instrumentation exports standardized spans; execution history logs provide an immutable audit trail (`GET /runs/:id/history`).
- **Dual Authentication & Ownership:** Session-cookie authentication (`HttpOnly`, `SameSite=Lax`) with `scrypt` password hashing for the operations dashboard; constant-time SHA-256 bearer tokens for CLI, runners, and automated integrations; immutable workflow ownership inherited by runs.

---

## 3. Architecture

```text
┌─────────────────┐       ┌────────────────────────────────────────────────────────┐
│   Client / UI   │ ────> │                      Express API                       │
└─────────────────┘       │   routes • auth • ownership • scheduler • outbox       │
                          └──────────────────────────┬─────────────────────────────┘
                                                     │
                                                     ▼
                          ┌────────────────────────────────────────────────────────┐
                          │                  PostgreSQL Database                   │
                          │   runs • steps • attempts • checkpoints • approvals   │
                          │   outbox_messages • controlled_publication_effects     │
                          └──────────────────────────┬─────────────────────────────┘
                                                     │ Outbox Poller
                                                     ▼
                          ┌────────────────────────────────────────────────────────┐
                          │                     BullMQ / Redis                     │
                          │   ephemeral queue transport & operation references     │
                          └──────────────────────────┬─────────────────────────────┘
                                                     │ Job Dispatch
                                                     ▼
                          ┌────────────────────────────────────────────────────────┐
                          │                     Worker Process                     │
                          │   fenced lease claim • execute • atomic commit         │
                          │                     ┌───────────┐                      │
                          │                     │  Harness  │                      │
                          │                     └─────┬─────┘                      │
                          └───────────────────────────┼────────────────────────────┘
                                                      │
                                   ┌──────────────────┴──────────────────┐
                                   ▼                                     ▼
                        ┌─────────────────────┐               ┌─────────────────────┐
                        │    LLM Providers    │               │    External Tools   │
                        │    Google Gemini    │               │   Receiver Ledger   │
                        └─────────────────────┘               └─────────────────────┘
```

1. **Express API:** Validates incoming requests, authenticates callers via session cookies (web dashboard) or bearer tokens (CLI and API clients), applies pending database migrations on start, manages immutable workflow ownership, and writes run creation keys atomically.
2. **Outbox Dispatcher:** Reads pending dispatches from PostgreSQL in batches of 100 until none is left, and pushes operation job references to BullMQ. A row that cannot be a valid job is set aside, and scheduling repair dispatches its step again. If Redis is restarted or flushed, deliveries are rebuilt from PostgreSQL: once a job has been published for longer than `DISPATCH_RECOVERY_MS` (default 10 s) and its step is still `READY`, the scheduler asks the queue whether it still holds the job, and re-dispatches the step under a new dispatch generation only if it does not. A long backlog causes no re-dispatches.
3. **Worker:** Receives a job reference, verifies eligibility against PostgreSQL, claims a time-bounded lease, and invokes the operation through the harness.
4. **Harness & Tool Boundary:** Maps model inputs/outputs, invokes Google Gemini (`gemini-3.5-flash`), Groq (`openai/gpt-oss-120b`) or the scripted provider, enforces tool allowlists, checks capability contracts, and executes deterministic or side-effecting operations.
5. **Atomic Result Commit:** Worker commits operation outputs, creates successor steps, advances run status, and commits the checkpoint in a single PostgreSQL transaction.

---

## 4. Tech Stack

- **Runtime & Language:** Node.js v24+, TypeScript 5.9 (strict ESM)
- **API Framework:** Express 5.1
- **LLM Integration:** Google Gemini SDK (`@google/genai` 2.27+) targeting `gemini-3.5-flash`; Groq through its OpenAI-compatible Chat Completions API over plain `fetch` (default `openai/gpt-oss-120b`)
- **Database & Storage:** PostgreSQL 17 (Docker Compose image; via `pg` pool, schema migrations in `packages/db`)
- **Queue & Transport:** Redis 7, BullMQ 5
- **Authentication:** Dual-mode authentication:
  - Session-cookie web auth (`POST /auth/login`, `POST /auth/logout`, `GET /me`, HTTP-only `agentflow_session`, `scrypt` password hashing)
  - Bearer token auth (`Authorization: Bearer <token>`, constant-time SHA-256 verification)
- **Reference Durable System:** DBOS TypeScript SDK 5.2.11 (`@dbos-inc/dbos-sdk`)
- **Operations Console:** React 19, Vite 7, React Router 7, Recharts (usage chart); Playwright smoke tests
- **Public Site:** React 19, Vite 7, build-time evidence plugin; three.js with `@react-three/fiber` for an optional, lazy-loaded hero backdrop
- **Design System (`packages/ui`, shared by console and site):** Tailwind CSS v4, shadcn/ui on Radix primitives, Lucide icons, Sonner toasts, cmdk command palette. Monochrome tokens with light, dark and system themes; three font tokens: Newsreader (display), DM Sans (UI and body), Geist Mono (data)
- **Validation & Schemas:** Zod 4
- **Telemetry:** OpenTelemetry SDK (`@opentelemetry/sdk-node`, `@opentelemetry/api`)
- **Testing & Verification:** Vitest 4, Docker Compose, GitHub Actions (`.github/workflows/ci.yml`)

---

## 5. Project Structure

```text
AgentFlow/
├── apps/
│   ├── api/                 # Express 5 control API, dual auth, scheduler, outbox
│   ├── cli/                 # `agentflow` terminal CLI (thin HTTP client of the API)
│   ├── worker/              # BullMQ worker process, fenced claim, execution
│   ├── web/                 # React 19 / Vite operations console (session auth)
│   └── site/                # Public project site (static SPA; figures read from evaluation-results/ at build)
├── packages/
│   ├── config/              # Environment configuration & validation (native .env loading)
│   ├── db/                  # PostgreSQL pool, migrations (runs, approvals, sessions, users)
│   ├── evaluation/          # Real multi-process runner, fault hooks, DBOS runner, seeded simulator
│   ├── harness/             # LLM provider registry, Gemini and Groq adapters, tools, live-validate CLIs
│   ├── plugins/             # The plugin interface: loads what operators install into the API and workers
│   ├── research/            # Fixed evaluation corpus, cloud-comparison workflow, scripted provider
│   ├── runtime/             # Core durable domain transactions, state machine, leases
│   ├── sdk/                 # TypeScript SDK: /v1 client, defineWorkflow, step worker. The one package that is compiled
│   ├── shared/              # Canonical JSON, queue contracts, shared schemas
│   ├── telemetry/           # OpenTelemetry span exporters and attribute schemas
│   └── ui/                  # Shared design system: Tailwind v4 theme, shadcn/ui components, AgentFlow mark
├── examples/                # Workers for your own steps, with the SDK and in plain Node, and an example plugin
├── evaluation-results/      # Evaluation evidence (real campaigns and labelled simulator output)
├── tests/
│   ├── unit/                # Unit tests: Gemini adapter (mocked), auth, research, harness, evaluation
│   ├── integration/         # Real PostgreSQL + Redis suite (durable path, session auth, opt-in live Gemini)
│   └── e2e/                 # Playwright console smoke tests and README screenshots (isolated stack)
├── docs/screenshots/        # Console screenshots (scripted provider), regenerated by `pnpm screenshots`
└── docker-compose.yml       # Local PostgreSQL 17 and Redis 7 services
```

---

## 6. Reference Workflow

The primary evaluation and demonstration workload is the nine-step **Cloud Comparison Workflow**:

```text
search-aws (DETERMINISTIC)
    ↓
search-azure (DETERMINISTIC)
    ↓
search-gcp (DETERMINISTIC)
    ↓
collect-sources (DETERMINISTIC)
    ↓
analyze-pricing (AGENT - LLM)
    ↓
analyze-features (AGENT - LLM)
    ↓
generate-report (DETERMINISTIC)
    ↓
approve-publication (APPROVAL GATE - Human Reviewer)
    ↓
publish-report (CONTROLLED SIDE EFFECT - Idempotent Receiver)
```

- **Fixed Deterministic Corpus:** Uses six versioned, immutable provider source records (`cloud-comparison-2026-09-30.v1`, hash `79b076dd...`). This prevents changing live web content from confounding reliability benchmarks.
- **Approval Gate:** The generated Markdown report, source citations, and publication target are bound by SHA-256 hashes into an approval proposal. The run suspends in `WAITING` until an authorized reviewer (`research-reviewer` role) approves the exact payload hash.
- **Idempotent Publication:** Calls `publishToControlledReceiver` with `RECEIVER_IDEMPOTENT_WRITE`. The controlled receiver commits the receipt into its own ledger (`controlled_publication_effects`) in a transaction separate from the step checkpoint. It is independent of the checkpoint commit, not a separate service: it runs in the worker process and its table lives in the same PostgreSQL database.

---

## 7. Reliability & Recovery

### Crash & Restart Invariants
When a worker process crashes abruptly (e.g. `SIGKILL` or hardware power loss):
1. **Committed Steps are Preserved:** Any step with an `after-checkpoint-commit` timestamp remains committed in PostgreSQL. On restart, the worker queries eligible steps and skips all committed work.
2. **Unfinished Steps are Re-claimed:** The recovery scheduler identifies the expired lease, increments the fencing epoch, and re-dispatches the step.
3. **Pending Approvals Survive Restarts:** The workflow remains in `WAITING` state across full API and worker restarts; when services resume, the approval gate can be completed without data loss.

### Side-Effect Safety Contract
AgentFlow does **not** claim universal exactly-once execution across arbitrary uncoordinated systems (an impossibility over fallible networks). Instead, side-effect safety is achieved through an explicit contract:
- **Cooperating Receivers (`RECEIVER_IDEMPOTENT_WRITE`):** The runtime supplies a deterministic idempotency key derived from the trial/workflow envelope. If a worker crashes after the receiver commits but before the local checkpoint commits, the retried request presents the same key, allowing the receiver to return the existing receipt without duplicate side effects.
- **Non-Cooperating Receivers (`UNSAFE_WRITE`):** If a crash occurs after an uncoordinated write, the outcome is fundamentally ambiguous. AgentFlow halts the run in `UNKNOWN` state and flags it for `RECONCILIATION`, refusing to blindly resend.
- **Steps on Your Own Workers (`REMOTE`):** The same rules hold. AgentFlow cannot see when your worker sends a write, so it treats a claimed `UNSAFE_WRITE` step as sent: if the worker disappears, the run waits for reconciliation. A write that sends the step's `idempotencyKey` can be declared `RECEIVER_IDEMPOTENT_WRITE` and is retried.

---

## 8. Evaluation

The evidence comes from two different kinds of campaign, and they must not be conflated:

- **Real campaigns (measured):** separate API, worker, and baseline OS processes (`packages/evaluation/src/real-runner.ts`) against live PostgreSQL and Redis, with abrupt `SIGKILL` at named execution boundaries and an independent receiver ledger. Latencies, recovery times, LLM-call counts, and duplicate effects are measured from persisted events.
- **Seeded simulator (modelled):** an in-process deterministic model of the same nine-operation workload (`packages/evaluation/src/cli.ts`, `pnpm eval:simulate`). Its latencies are fixed per-operation constants plus a sampled 2–4 ms checkpoint cost, and its receiver/checkpoint behaviour is encoded in the model. It explores design trade-offs; it is **not** runtime acceptance evidence.

### Evaluated Systems
- **B0 (Volatile Baseline):** Standard in-memory agent loop with bounded retries. On crash, process restarts from step 1, repeating all prior work; non-idempotent writes.
- **B1 (Volatile Baseline + Stable Keys):** Restarts from step 1 on crash, but uses a stable receiver key to isolate receiver deduplication from checkpoint recovery.
- **A0 (AgentFlow Ablation):** Full AgentFlow checkpoint durability, but with receiver cooperation disabled (`UNSAFE_WRITE`) by an evaluation-only adapter.
- **A1 (Full AgentFlow):** The production sequential durable runtime with PostgreSQL checkpoints and receiver idempotency contracts.
- **DBOS (Reference):** Matched common subset executed using the DBOS TypeScript SDK v5.2.11 against a dedicated PostgreSQL database (`agentflow_reference_eval`).
- **C1 (Temporal-style baseline, in-repo):** Every workflow step is an activity whose result is recorded on completion and replayed after a restart. Every LLM call (and, in an agent loop, every tool call) is also its own recorded activity, so a recorded response is never re-requested. Activities retry whole on failure. No Temporal server is used: this is a minimal reimplementation of the semantics.
- **C1-step (Temporal-style variant, in-repo):** C1 with the whole agent loop inside one step activity: only completed steps are recorded, so a crash in the middle of an agent loop re-runs the loop from its first call. It differs from C1 only in journal granularity.
- **C2 (LangGraph-style baseline, in-repo):** A full-state checkpoint after each node; a restart resumes from the last checkpoint. The LLM call inside a node is not journaled separately.
- **A1-nojournal (ablation):** A1 with LLM journal replay disabled through an evaluation-only worker option (each attempt gets fresh harness ordinals), and with the response cache off. It isolates what the journal contributes.
- **A1-cache (ablation, R1 only):** A1 on a workflow version with `cacheScope: "version"`, so identical requests are answered across runs.
- **N0 (naive agent script, token proof):** `naive-agent.ts`, the way agents are commonly written without a runtime: steps run top to bottom in memory, the provider is called directly, a failed step is retried whole (3 attempts), a crash restarts the script from step 1, and duplicate triggers are not detected. Its prompts are identical to A1's (`--context minimal`), so any extra tokens are re-executed work.
- **N0-history (naive script, token proof):** N0 keeping one chat transcript for the whole run and resending it on every call: isolates context bloat.
- **N1 (naive script + file checkpoint, token proof):** N0 plus a JSON checkpoint file after each completed step, resumed on restart (no per-call journal, no lock).

### Workloads

- **cloud-comparison (default):** the nine-step reference workflow above. Every AGENT step makes exactly one LLM call, so C1 records responses at the same granularity as AgentFlow's journal and is **expected to tie A1** under crash faults. DBOS and C2 checkpoint per step/node, so they repeat a response that arrived but was not yet checkpointed (E2B).
- **tool-research (`--workload tool-research`, scripted only):** four deterministic corpus steps, then one AGENT step, `investigate`, that reads four corpus sources through the PURE `read-source` tool, one per turn, and then answers: **five LLM calls in one step**. The `ScriptedToolResearchProvider` uses the same word-count estimate as the reference provider (provenance `estimated`), and the workflow sets `cacheScope: "off"` so every first-time call reaches the provider. Every system runs the same agent loop and sends identical prompts. Only scenarios E0, E1, E2 and E2B are defined; E2 and E2B crash after call `--crash-turn` (default 3) of the loop. This workload separates per-call journaling (A1, C1) from per-step checkpointing (C1-step, DBOS, C2) *within* a step.

### Injected Fault Scenarios (E0–E9 + E2B, D1, R1; real runner)
- **E0:** No fault (baseline overhead, checkpoint latency).
- **E1:** Crash before executing step 6 (`analyze-features`), after five committed steps.
- **E2 (E2a, journal-write window):** Crash after the `analyze-features` provider response, before its local checkpoint commit. In AgentFlow the crash fires *before* the response reaches the LLM journal (hook `after-provider-response`), so the call is necessarily repeated. This is the unavoidable window between receiving a response and persisting it. The definition is unchanged from earlier campaigns, so their E2 results stay comparable.
- **E2B (after journal commit):** Crash after the `analyze-features` response has been committed to the LLM journal, but before the step checkpoint (hook `after-llm-journal-commit`). AgentFlow replays the journalled response with zero provider calls. Baselines have no journal, so for them this is the same instant as E2: the response exists only in memory.
- **E3:** Injected transient provider 503 on `analyze-pricing` (two failures, then success).
- **E4:** Read timeout (50 ms) on `search-azure`.
- **E5:** Remote success / local crash (worker killed after receiver commit, before step checkpoint).
- **E6:** Same crash as E5, but the publication is declared `UNSAFE_WRITE` (no receiver idempotency).
- **E7:** API and worker processes killed and restarted while an approval is pending.
- **E8:** Provider HTTP 429 on the first two `analyze-pricing` calls (injected at the provider boundary, so every system sees the same rejections), followed by retries. Rejected calls are counted as calls but not as billed tokens. With a live provider, genuine 429s are counted the same way. Real runner only: the simulator would wrongly bill rejected calls.
- **R1:** Repeated identical fault-free runs (requires `--context minimal`). It measures the version-scoped response cache (A1-cache vs A1) and is the only scenario where A1-cache is allowed, so cache savings never mix with fault results.
- **E9 (retry after an accepted response):** a transient error fails `analyze-features` right after its response was accepted (hook `after-llm-journal-commit`, fired at the same logical point by AgentFlow, the shared baseline loop and the naive scripts). No crash. AgentFlow's retry replays the journalled response; systems without a per-call record call the provider again.
- **D1 / D1-concurrent (duplicate trigger):** the same run is submitted twice, one after the other or at the same instant (AgentFlow: two `POST /runs` with one creation key; baselines: a second invocation of the same script). For AgentFlow, D1-concurrent also checks that exactly one run row exists for the key.
- A crash in the middle of a streamed response is not a scenario: no provider adapter streams responses.

On the tool-research workload, E1 crashes before `investigate` starts, E2 crashes after the provider returns call 3 (before AgentFlow journals it), and E2B crashes after call 3 is journalled. Token metrics count one logical call per step and turn, so the calls of one loop are never counted as repeats of each other.

The simulator uses the same scenario names, but its fault positions are not identical (for example, simulator E1 crashes after the `collect-sources` checkpoint).

---

## 9. Results

### Real campaigns (measured)

| Campaign | Systems | Scenarios | Trials | Finding |
|---|---|---|---|---|
| **Primary Real Matrix** | B0, B1, A1 | E0–E7 | **120** (5/condition) | A1: **0 committed re-executions** and **0 duplicate effects** in all 40 trials; all E0–E5 and E7 trials `SUCCEEDED`, all E6 trials ended `UNKNOWN`. A1 repeated **0** LLM calls on E1, E5, E6, E7 versus 5–10 per condition for B0/B1. On E2 A1 repeated the one uncommitted call per trial (5 total), as designed. |
| **Targeted A0 Ablation** | A0 | E0, E5, E6 | **15** (5/condition) | A0 preserved checkpoints but produced a duplicate effect in **5/5** E5 and **5/5** E6 trials: checkpoint durability alone does not prevent duplicate effects after a remote-success/local-crash. |
| **DBOS Reference** | DBOS | E0, E1, E2, E5, E7 | **25** (5/condition) | DBOS also showed 0 committed re-executions and 0 duplicates on the common subset; p95 crash-to-resume 2.39–2.47 s (includes process relaunch; not a like-for-like latency comparison). |
| **Acceptance DEMO** | A1 | DEMO | **1** | See [Demo](#10-demo). |
| **Multi-call workload** (tool-research, scripted) | A1, A1-nojournal, C1, C1-step, C2, DBOS | E0, E1, E2, E2B | **120** (5/condition) | All 120 trials `SUCCEEDED` with the expected answer and 0 duplicate effects. Crash after call 3 of 5 had been journalled (E2B): A1 and C1 repeated **0** calls; C1-step, C2, DBOS and A1-nojournal repeated **3 calls (947 estimated tokens) per run**. Crash before call 3 was journalled (E2): A1 and C1 repeated the 1 un-journalled call (356 tokens), the others 3 (947). A1 replayed 3 calls per E2B run from its journal (4,735 tokens saved over 5 runs). |

- **Checkpoint commit latency (A1):** p95 per condition **24–32 ms** on local PostgreSQL (A0: 26–34 ms). Instrumentation overhead is included.
- **Crash recovery (A1, 1,000 ms lease):** p95 crash-to-resumed-operation **1.19–1.23 s**.
- **E6 (unsupported receiver):** A1 halted in `UNKNOWN`/`RECONCILIATION` with **0 duplicate effects** in 5/5 trials; B0, B1, and A0 each duplicated in 5/5 trials.
- **Sample size:** with 5 trials per condition, a 0/5 failure count bounds the per-trial failure rate only loosely (Wilson 95% upper bound ≈ 43%). These results show the invariants held in every observed trial; they are not statistical guarantees, and latency percentiles are descriptive.

### Seeded simulator (modelled, not measured)

| Campaign | Systems | Scenarios | Simulated trials | Model output |
|---|---|---|---|---|
| **E5 model sweep** | B0, B1, A0, A1 | E5 | 4,000 (1,000/system) | A1 and B1: 0 duplicates; A0 and B0: duplicates in 1,000/1,000. The model is deterministic for this condition, so the trial count adds no statistical evidence about the real runtime. |
| **Checkpoint granularity model** | A1 | E0, E1, E5 | 900 (g = 1, 2, 4) | Grouping checkpoints over non-side-effecting operations reduced *modelled* median elapsed time by 7–8% (g=2) and 10–12% (g=4), with 0 modelled duplicates. Production AgentFlow always checkpoints per operation; grouping is not implemented in the runtime. |

**What the multi-call result shows.** The gap between A1 and C2/DBOS grows with the number of LLM calls a step has made before a crash: per-call journaling saves the calls already returned, per-step checkpointing repeats all of them. C1, which also records each call, ties A1, and C1-step, which differs from C1 only in recording the agent loop as one activity, behaves like C2 and DBOS. The difference therefore comes from **journal granularity, not from AgentFlow as a product**: a Temporal or DBOS application that makes every LLM call its own activity or step gets the same saving. All token figures are scripted estimates (n = 5 per condition, zero-variance by construction); no live provider was used.

> [!NOTE]
> Token counts are labelled estimates from the scripted research provider (`usageProvenance: "estimated-scripted-provider"`, word count × 1.35), not billed provider usage.

---

## 10. Demo

`pnpm eval:demo` runs the nine-step cloud-comparison workflow as one A1 run against real PostgreSQL and Redis, with the API, worker, and supervisor as separate OS processes:

1. **Workflow initiation:** the run starts over the fixed six-document corpus.
2. **Progress checkpointing:** the first five operations (`search-aws` through `analyze-pricing`) commit checkpoints.
3. **Fault 1 (worker crash):** the worker is killed with `SIGKILL` at `before-operation` on `analyze-features`.
4. **Recovery 1:** the supervisor starts a replacement worker; after the 15 s lease expires the step is re-dispatched at a new fencing epoch, and the five committed steps are not re-executed.
5. **Approval gate:** the report is generated and the run waits (`WAITING_APPROVAL`).
6. **Fault 2 (API and worker restart):** both processes are killed while the approval is pending.
7. **Recovery 2:** after restart the pending approval is reloaded from PostgreSQL with an unchanged payload hash.
8. **Role-gated approval:** a reviewer holding `research-reviewer` approves (in the dashboard, or by the supervisor after a 120 s timeout); resubmitting the same decision is verified to be an idempotent replay.
9. **Fault 3 (crash after receiver commit):** the receiver commits the publication to `controlled_publication_effects`, then the worker is killed before its local checkpoint commit.
10. **Recovery 3:** after lease expiry, attempt 2 presents the same idempotency key; the receiver returns the existing receipt and the final checkpoint commits.
11. **Ledger truth:** the independent receiver ledger holds exactly one publication effect (`duplicateEffects = 0`) and the run ends `SUCCEEDED`.

Use `--non-interactive` to skip the dashboard wait and `--no-keep-alive` to exit when the run finishes. The DEMO API listens on all interfaces (`0.0.0.0:3000`) and, unless overridden, accepts publicly known credentials: the bearer token `DEMO_TOKEN` in `packages/evaluation/src/runner-config.ts` (override with `AGENTFLOW_DEMO_TOKEN` or `--token`) and the console password `demo-operator-2026` (override with `AGENTFLOW_ADMIN_PASSWORD`). Run it only on a machine and network you trust. Evidence:

- [`evaluation-results/real-1791004304094-c27bb567/`](evaluation-results/real-1791004304094-c27bb567/) — original acceptance run (revision `a2fdfed`, supervisor approval).
- [`evaluation-results/real-demo-audit-20261004/`](evaluation-results/real-demo-audit-20261004/) — re-run during the final audit (revision `06cbe43` plus the audit diff, approval submitted through the dashboard): `SUCCEEDED`, 0 committed re-executions, 0 repeated LLM calls, 1 receiver effect, crash-to-resume 14.7–15.2 s with the 15 s lease.

### Demo mode (`pnpm demo`)

`pnpm demo` is the presentation version: one command starts an isolated stack (database `agentflow_demo`, Redis DB 2, API on `127.0.0.1:3200`, console on `http://localhost:4200`, one supervised worker) with the scripted provider, fully offline, and walks through four acts. Each act waits for Enter, injects its faults, checks the outcome against the API and database (✓ / ✗), and says where to point in the dashboard. Sign in as `admin` / `agentflow-demo`; the credentials are publicly known, which is why the demo API listens on localhost only.

| Act | Shows | Faults |
|---|---|---|
| 1 | Journal replay, fencing epoch, committed steps not re-executed, tokens saved | worker `SIGKILL` after `analyze-features`' LLM response is journalled |
| 2 | Approval survives a full restart with the same payload hash; role-gated review | API and worker killed while the run waits for approval |
| 3 | Same idempotency key on retry, stored receipt returned, exactly one receiver effect; Result panel and PDF | worker `SIGKILL` after the receiver commits `publish-report` |
| 4 | `TIMEOUT` and `TRANSIENT` classification with backoff retries; approval from the CLI (`runs watch`, `approvals approve`) | injected timeout on `search-azure`, two 503s on `analyze-pricing` |

Flags: `--acts 1,3` runs a subset; `--keep-data` keeps earlier demo runs (e.g. a rehearsal) instead of resetting; `--live` lets the worker use `GEMINI_API_KEY` / `GROQ_API_KEY` (they are blanked otherwise, even if `.env` sets them). `pnpm demo:check` runs every act unattended and exits non-zero if any check fails (about 30 s); use it as a rehearsal. Process logs go to `test-results/demo/`. Leases are 3 s here, so the recovery times it shows are not the 15 s-lease measurements above; `pnpm eval:demo` remains the evidence-producing acceptance run.

---

## 11. Limitations

- **Python Prototype Unimplemented:** An early conceptual Execute → Remember → Control research prototype was described in design documents, but was **not implemented in code** (zero `.py` files exist). The functional implementation is entirely in TypeScript.
- **Live Provider End-to-End Campaigns Deferred:** The production Google Gemini provider adapter (`GeminiProvider` using `@google/genai` and `gemini-3.5-flash`) is implemented and validated by unit tests mocking wire protocol, tool execution, and token usage, plus an opt-in live integration test (`pnpm test:gemini-live`) and CLI validator (`pnpm validate:gemini`). The Groq adapter has the same structure (`pnpm test:groq-live`, `pnpm validate:groq`), but it has not yet been exercised against the live Groq API. However, multi-trial reliability evaluation campaigns were executed using the deterministic `ScriptedResearchProvider` to eliminate non-deterministic external network flakiness, rate limits, and token costs from the benchmark findings.
- **Primary Matrix Sample Count:** The real process matrix was executed at 5 trials per condition (120 real OS process executions). The invariants held in every observed trial, but five trials cannot bound rare failure rates, and latency percentiles are descriptive.
- **Large-Sample Results Are Simulated:** The 4,000-trial E5 sweep and the 900-trial granularity study come from the deterministic seeded simulator, not the runtime. No large-sample real campaign was run, and checkpoint grouping is not implemented in the runtime.
- **DBOS Sample Count:** The DBOS reference system was evaluated over 25 trials on the common subset.
- **Single-Machine Testbed:** All experiments were conducted on a single host running containerized PostgreSQL and Redis. Distributed cluster partitions and multi-region failovers were outside the MVP scope.
- **Token Count Estimates:** Token figures from the scripted provider are estimates based on word count, not billed provider tokens.
- **Usage Normalization:** Every adapter maps provider usage to one convention: `inputTokens` covers all billed input (cached and tool-use prompt tokens included; `cachedInputTokens` is a subset), and `outputTokens` covers all billed output (thinking tokens included; `reasoningTokens` is a subset). `totalTokens` is the provider's own total, copied verbatim. For Gemini that means output = `candidatesTokenCount + thoughtsTokenCount`. In a live `gemini-3.5-flash` check on 2026-11-18, one short reasoning prompt reported 4 candidate tokens and 277 thought tokens. Output is now recorded as 281, and input + output equalled the provider's `totalTokenCount` (317). Usage rows written before this change recorded candidates only, so they under-count output tokens for thinking models. Calls with no reported usage keep `null` counts with provenance `unknown` and are listed as unreported, never estimated.
- **Report Quality Not Evaluated:** The report-hash and citation checks prove artifact integrity, not semantic report quality.
- **LLM Journal Window and DBOS Granularity:** AgentFlow journals each LLM response in its own short transaction (`harness_operations` + `provider_calls`), before the step checkpoint. A crash between the provider response and that commit (E2/E2a) still repeats the call and its billed tokens. The DBOS reference wraps each agent step in one DBOS step. A DBOS application that makes every LLM call its own `@step` would also avoid the E2B repeat, so the E2B difference measures *per-call journaling by default*, not a capability DBOS cannot express.
- **Response Cache Scope and Claims:** In the reference workflow every AGENT step has distinct instructions, so the default `run` scope practically never hits. With `full` context each analysis prompt carries the per-run `publicationTarget`, so `version`-scope hits need byte-identical run input. With `minimal` context (§2.4) the analysis prompts no longer depend on it, so repeated runs over the same corpus and assumptions can hit. A `version`-scoped hit returns a previously generated response for an identical request. That deliberately removes live-provider nondeterminism for repeated runs, which is why it is opt-in. Cache savings come from repeated work, not from fault tolerance. They are reported separately from journal replay and are not part of any fault-scenario comparison against DBOS or the baselines.
- **Context Minimization Is Not a Fault-Tolerance Result:** Declaring `inputs` is prompt design that any orchestrator's workflow author could do. Its savings are reported as their own ablation, with the same prompts given to every system in a `--context minimal` campaign, and are never credited to AgentFlow's recovery mechanisms. Scripted-provider reductions are word-count estimates of the JSON prompt (`estimated`). Only live provider runs give `reported` billed reductions.
- **Budgets Are Checked Between Calls:** A budget is evaluated before each provider call and after each response, never mid-call, so one call can overshoot by its own size. Calls whose usage the provider did not report (provenance `unknown`, for example lost responses) cannot be charged; they are reported as `unreportedCalls`. Cost accuracy depends entirely on the configured price table. A run with `maxCostUsd` stops when a provider does answer but the answer cannot be priced.
- **Campaign Cost Guard:** Live campaigns require `--max-campaign-tokens`. The runner stops before the next trial once the reported tokens spent reach the ceiling, so the trial in progress can overshoot it. `--dry-run` projections are planning estimates, not usage.
- **Extending It Takes the Operator, or Your Own Worker:** Your own code runs as `REMOTE` steps on your own workers (section 13.9). Tools for agent steps, step handlers and external writes inside AgentFlow's own workers come from plugins, which only the operator can install (section 13.10). A tenant cannot add a tool that a model calls. The TypeScript SDK is not on npm yet: pack it from this repository. The other effect classes (`PURE`, `REPEATABLE_READ`, `TRANSACTIONAL_LOCAL_WRITE`, `RECONCILIABLE_WRITE`) are defined but not accepted on tool steps; remote steps also accept `PURE` and `REPEATABLE_READ`.
- **Reconcile UI Not End-to-End Tested:** Operators resolve `UNKNOWN` effects from the run page (or `POST /tool-executions/:id/reconcile`). The API path is covered by the integration suite; the console's Reconcile dialog is not in the Playwright smoke tests, which have no way to produce an `UNKNOWN` effect.

### Threats to Validity

- **Provider determinism:** the scripted provider has zero nondeterminism. Live models do not, even at temperature 0 with a seed, so repeated calls can differ in tokens and text.
- **Testbed:** a single machine with containerized PostgreSQL and Redis. No network partitions or multi-node scheduling.
- **Sample size:** campaigns run a small number of trials per condition. Intervals are 95% bootstrap (means) and Wilson (rates), and are descriptive when n is small.
- **Baseline fidelity:** DBOS uses its real SDK, but on a matched common subset. C1 (Temporal-style) and C2 (LangGraph-style) are in-repo reimplementations of the relevant semantics, not the products, and none were tuned by their maintainers. A DBOS app that wraps each LLM call in its own step would behave like C1.
- **Workload shape:** with one LLM call per AGENT step, per-call journaling (A1, C1) and per-step checkpointing (DBOS, C2) differ only when the crash lands between response and checkpoint (E2B). The tool-research workload (five calls in one step) shows the repeated work growing with the calls already made, but it is one scripted workload with a fixed crash point (call 3), not a distribution of real agent traces.
- **Pricing and caching assumptions:** cost figures depend on the operator-configured price table. Provider-side prompt caching (for example Groq's automatic cache) and its TTL can change billed input between otherwise identical runs.
- **Tokenizers differ across providers:** token counts are compared between systems within one provider, never across providers.

---

## 12. Research Positioning

AgentFlow is an engineering investigation into **restricted, inspectable durable execution for AI agents**. It does **not** claim to invent durable execution (established by systems like Temporal, DBOS, and Cadence) nor does it claim universal exactly-once execution over arbitrary networks.

The project's research contribution lies in:
1. Identifying and measuring the practical cost and overhead of durable checkpointing for multi-step agent tool workflows.
2. Demonstrating the necessity of explicit receiver idempotency contracts to prevent duplicate side effects after remote-success/local-crash failures.
3. Formally handling ambiguous external write outcomes via an `UNKNOWN` / `RECONCILIATION` state machine rather than unsafe automatic resends.
4. Preserving human-in-the-loop approval decisions across abrupt infrastructure failures.

---

## 13. Getting Started

### Prerequisites
- Node.js v24.0.0 or higher
- pnpm v11.9.0 or higher
- Docker & Docker Compose

### 1. Environment Setup
```powershell
pnpm install

# Start PostgreSQL 17 and Redis 7. A fresh volume also creates agentflow_test,
# agentflow_acceptance_eval, and agentflow_reference_eval (infra/docker/init).
docker compose up -d postgres redis
```

On an existing PostgreSQL volume, create any missing databases once:

```powershell
docker compose exec postgres psql -U agentflow -d agentflow -c "CREATE DATABASE agentflow_test" -c "CREATE DATABASE agentflow_acceptance_eval" -c "CREATE DATABASE agentflow_reference_eval"
```

Copy the example environment configuration to `.env` (the config package loads `.env` from the working directory or the repository root when a process starts):

```powershell
copy .env.example .env
```

### 2. Configure Authentication & Optional Gemini Key

The API supports dual authentication: **Session Cookies** for the React web operations console and **Bearer Tokens** for CLI, runners, and automated API clients. The API refuses to start unless at least one is configured: a bearer credential in `AGENTFLOW_AUTH_CREDENTIALS`, or `AGENTFLOW_ADMIN_PASSWORD`.

#### A. Web Operations Console (Username & Password)
Set an administrator password in `.env` (or environment variable). When the API starts, it provisions the `acceptance-owner` user (username defaults to `admin`) with `research-reviewer` and `operator` roles. This is an upsert: the username, password and roles are reset to these values on every API start, and a changed password signs every existing session out. Sessions are HttpOnly cookies valid for 7 days; the database holds only their SHA-256. They are marked `Secure` in production (`NODE_ENV=production`) and whenever the login request itself arrived over HTTPS. Expired sessions are deleted when they are presented and whenever a new session is created.

Failed logins are throttled per client IP and username: after 5 failures within 15 minutes, `POST /auth/login` answers `429 TOO_MANY_LOGIN_ATTEMPTS` with `Retry-After` until the oldest failure ages out, and a successful login clears the count. The limiter is in memory, per API process, so a restart resets it. Behind a reverse proxy every client appears with the proxy's IP, so the limit then applies per username. An unknown username costs the same scrypt check as a wrong password, so response time does not reveal which usernames exist.

```env
AGENTFLOW_ADMIN_PASSWORD="ChooseYourSecurePassword"
AGENTFLOW_ADMIN_USERNAME="admin"
```

**Other accounts.** People get an account from an invitation or, if you allow it, by signing up. All of this is off until you set it in `.env`:

| To allow | Set |
|---|---|
| Password resets by email | `AGENTFLOW_SMTP_URL`, `AGENTFLOW_MAIL_FROM` and `AGENTFLOW_WEB_URL` |
| Sign-in through an OpenID Connect provider | `AGENTFLOW_OIDC_ISSUER`, `AGENTFLOW_OIDC_CLIENT_ID`, `AGENTFLOW_OIDC_CLIENT_SECRET` and `AGENTFLOW_WEB_URL`. Register `<AGENTFLOW_WEB_URL>/api/auth/oidc/callback` at the provider |
| Sign-up without an invitation | `AGENTFLOW_SIGN_UP=password`, `oidc` or `password,oidc`, and `AGENTFLOW_MAX_DAILY_TOKENS`. `AGENTFLOW_SIGN_UP_DOMAINS` limits it to some email domains |

- **Sign-up** sends a link to the address, and the password is chosen from that link. Each new account owns an organisation of its own, whose runs use your provider keys. The daily token limit is per organisation, so many accounts together can spend many times that. Limit the domains, or set a spending limit at your provider.
- **Passwords** are changed under Settings, which signs every other session out. A reset by email needs an address the person has confirmed there. For anyone else, `pnpm reset-password <username>` prints a link to pass on. API keys keep working after either.
- **Single sign-on** creates an account only if `AGENTFLOW_SIGN_UP` includes `oidc`. An existing account is never matched by its email address: its owner connects the provider under Settings.
- The administrator's password comes only from `AGENTFLOW_ADMIN_PASSWORD`.

In production, the mail server must offer encryption (TLS), or nothing is sent.

#### B. Bearer Tokens (CLI, Tests & API Clients)
For programmatic access, generate a token and provision its SHA-256 hash in `AGENTFLOW_AUTH_CREDENTIALS`:

```powershell
node -e "const c=require('crypto');const t=c.randomBytes(32).toString('hex');console.log('token:',t);console.log(JSON.stringify([{id:'local-owner',tokenHash:c.createHash('sha256').update(t).digest('hex'),roles:['research-reviewer','operator']}]))"
$env:AGENTFLOW_AUTH_CREDENTIALS = '<JSON array printed above>'
```

A credential may also carry `expiresAt` (an ISO UTC timestamp); after it, the token is rejected. To revoke a token, remove its entry and restart the API.

#### C. Optional: Google Gemini Live API
To enable live LLM inference with Google Gemini (`gemini-3.5-flash`), add your Gemini API key to `.env`:

```env
GEMINI_API_KEY="your-gemini-api-key"
GEMINI_MODEL="gemini-3.5-flash"
```

Verify your Gemini configuration at any time:

```powershell
pnpm validate:gemini
```

#### D. Optional: Groq Live API
Groq is a second live provider (OpenAI-compatible Chat Completions). A worker registers it only when the key is set:

```env
GROQ_API_KEY="your-groq-api-key"
GROQ_MODEL="openai/gpt-oss-120b"
```

`openai/gpt-oss-120b` is the default because, per Groq's docs (checked 2026-11-18), it is a production model that supports both tool calling and strict `json_schema` structured outputs. Groq does not allow structured outputs and tool use in the same request, so the adapter rejects that combination as a `PERMANENT` error. Verify with:

```powershell
pnpm validate:groq
pnpm test:groq-live
```

Provider-specific feature support:

| Feature | Gemini | Groq |
|---|---|---|
| Tool calling | yes | yes (one call per turn; `parallel_tool_calls: false`) |
| Structured output | `responseSchema` | strict `json_schema`, not combinable with tools |
| Cached input tokens reported | `cachedContentTokenCount` | `prompt_tokens_details.cached_tokens` (automatic prompt caching on gpt-oss models) |
| Reasoning tokens reported | `thoughtsTokenCount`, billed as output | `completion_tokens_details.reasoning_tokens` only when returned; assumed inside `completion_tokens` (Groq docs do not say) |
| Explicit context caching (brief §2.3) | planned | not applicable |
| HTTP 429 / 5xx | `TRANSIENT` | `TRANSIENT`, honouring `retry-after`; Groq's 498 (flex capacity) is also `TRANSIENT` |

### 3. Database Migrations
```powershell
pnpm db:migrate
```

The API also applies any pending migration when it starts; `pnpm db:migrate` applies them without starting it. Applied files are recorded in `agentflow_migrations` and never edited afterwards.

Migration 0022 creates the PostgreSQL role `agentflow_tenant`, which requests run as. The login in `DATABASE_URL` needs `CREATEROLE` for that. If it lacks it, the migration stops, changes nothing, and names the commands for an administrator to run. The role belongs to the server, not the database, so create it before restoring a backup on another server.

### 4. Start Development Services
```powershell
# Terminal 1: Express API on port 3000
pnpm dev:api

# Terminal 2: BullMQ worker
pnpm dev:worker

# Terminal 3: Operations console (React 19 / Vite)
pnpm dev:web
```
The operations dashboard is served at `http://localhost:4173` and proxies `/api` to `http://127.0.0.1:3000`. Sign in with:
- **Username:** the value of `AGENTFLOW_ADMIN_USERNAME` (default `admin`; the user's id is `acceptance-owner`, which is not a login name)
- **Password:** The password configured in `AGENTFLOW_ADMIN_PASSWORD`

**Or run the API and worker in Docker.** `docker-compose.yml` also defines `api` and `worker` services built from `infra/docker/Dockerfile`. Compose passes them `AGENTFLOW_AUTH_CREDENTIALS`, `AGENTFLOW_ADMIN_USERNAME`, `AGENTFLOW_ADMIN_PASSWORD`, `AGENTFLOW_MODEL_PRICES` and the Gemini/Groq keys and models from your shell or `.env`. As in local development, the API starts only if a credential or the admin password is set. This Compose file is for development: every port is published on `127.0.0.1` only. The image itself defaults to `NODE_ENV=production`, in which the API and worker refuse to start without explicit `DATABASE_URL` and `REDIS_URL` values.

```powershell
docker compose up -d --build        # postgres, redis, api (:3000) and worker
pnpm dev:web                        # the console still runs from Vite and proxies to :3000
```

### 5. Run Test Suites
PostgreSQL and Redis must be running; the integration suite truncates `agentflow_test` only, so test files run serially (`--no-file-parallelism`).

```powershell
# Complete test suite: 559 unit + 294 integration. The 6 live-provider tests are skipped here,
# even when a key is set, so this never spends tokens.
pnpm test

# Fast in-memory unit tests only (559 tests, no Postgres/Redis required)
pnpm exec vitest run tests/unit

# Real PostgreSQL + Redis integration tests only
pnpm test:integration

# Console smoke tests (Playwright, installed Google Chrome). Starts its own API, worker and
# Vite on :3100/:4180 against agentflow_e2e_test and Redis DB 1, so dev data is never touched.
pnpm test:e2e

# Regenerate docs/screenshots (includes a worker crash at the E2B boundary and its recovery)
pnpm screenshots

# Live provider integration tests: opt-in. They call the real API and spend tokens on your key,
# so they run only through these scripts (or with AGENTFLOW_LIVE_TESTS=1), and only when the key is set.
pnpm test:gemini-live
pnpm test:groq-live

# Workspace typecheck and build
pnpm typecheck
pnpm build
```

### 6. Use the Operations Console

Sign in at `http://localhost:4173`. Every screenshot below was captured by `pnpm screenshots` with the deterministic **scripted** provider, so all token figures in them are word-count estimates (provenance `estimated`), not billed provider tokens.

![Run detail after a worker crash: lease expired, then the analyze-features response replayed from the journal](docs/screenshots/run-detail-recovered.png)

- **Runs** lists runs with server-side status, workflow and date filters kept in the URL. **New run** (or `Ctrl/Cmd+K` → *Start a new run*) opens the start form:
  - **Cloud comparison (reference)** offers two execution modes. Each creates its own immutable workflow version, so scripted evaluation evidence and live runs never mix: **Scripted** uses the `scripted-research` evaluation provider (no API key, no cost); **Live** calls Google Gemini or Groq with a model advertised by an online worker and uses tokens on your key.
  - **Your own workflows** run a chosen version; provider and model are fixed by that version's definition.
  - Input is a JSON object (the reference workflow is pre-filled). Advanced options set a creation key (idempotent restarts), a deadline, and token or cost budgets.
- **Run detail** shows the recovery events strip (lease expiries, re-dispatches, journal replays, cache hits), the step timeline, the token panel and a step inspector (input, output, attempts, usage, tool executions). Pause, resume and cancel are in the header. A pending approval is decided in place. When a side effect's outcome is `UNKNOWN`, **Resolve unknown effect** opens it, and an `operator` can **Reconcile** it: confirm it succeeded (receiver id and receipt) or fail the run for good. Nothing is ever resent.
- **Approvals** lists pending, unexpired approvals across your runs that one of your roles can decide. Each decision is bound to the persisted payload hash and needs a confirmation.
- **Usage** charts tokens per UTC day across your runs: billed tokens, and tokens avoided by journal replay and by the response cache, which are never billed and never added to the billed figure. A by-model table and provenance counts (`reported` / `estimated` / `unknown`) sit underneath. The page is served by `GET /usage?from&to` (owner-scoped, at most 92 days).
- **Workflows** lists your workflows; a workflow's page shows its immutable versions and each version's step definitions, with **Start run** preselecting it.
- **Settings** holds the theme (system, light or dark, saved in this browser) and your session's roles.

Statuses are shown by shape, icon and label rather than colour: a failed run is a solid chip, a waiting one a dashed chip, a succeeded one carries a check. The console's one colour is the muted red of error messages.

| Usage | Approvals | Workflow |
| --- | --- | --- |
| ![Usage page](docs/screenshots/usage.png) | ![Approvals page](docs/screenshots/approvals.png) | ![Workflow detail](docs/screenshots/workflow.png) |

The readiness line comes from `GET /runtime/providers`, which aggregates the providers that workers advertised in the last 30 seconds. Live mode is blocked only when workers are online but none has the selected provider configured: set `GEMINI_API_KEY` or `GROQ_API_KEY` on the **worker** and restart it. With no workers online the run is still accepted and queues until one starts. Readiness is advisory only — it never authorizes or schedules execution.

Token counts always come from persisted usage records with their provenance as recorded; the console never estimates them. Gemini rate-limit or quota errors (HTTP 429) are classified `TRANSIENT`, retried with backoff, and surface on the step's attempts if retries are exhausted.

### 7. Use the CLI

`agentflow` is a terminal client for a running AgentFlow API. It creates, publishes and runs projects of your own steps, and does what the dashboard does, plus `--json` output, meaningful exit codes, and live `watch`. It talks to the API over HTTP only, so ownership and role checks stay server-side.

In this repository, run it as `pnpm agentflow <command>`. Elsewhere, install the packed CLI, which needs Node 24. It is not published, and its name is a placeholder like the SDK's:

```powershell
pnpm cli:pack --pack-destination C:\packages
npm install --global C:\packages\agentflow-cli-0.1.0.tgz
```

**Build a project of your own steps:**

```powershell
agentflow init my-project      # agentflow.ts with a workflow, worker.ts, package.json, tsconfig.json
cd my-project
npm install C:\packages\agentflow-sdk-0.1.0.tgz   # from `pnpm sdk:pack`
agentflow login
agentflow dev                  # leave it running; start a run from another terminal
agentflow logs --follow        # what happens in the newest run
```

- **`dev`** publishes the workflows that `agentflow.ts` exports and runs their steps on your machine. When the code changes it finishes the step in hand and starts again. It issues itself an API key that can only run steps and revokes it at the end; if it is killed, the key expires within a week. If your login may not issue keys, set `AGENTFLOW_WORKER_TOKEN` to a key with the role `worker`. It loads `.env` from the project for your handlers.
- **`dev` takes real steps.** Handlers are named per environment, so it gets the steps of every run in the environment that uses those names. It asks first when the API is on another machine.
- **`deploy`** publishes the workflows whose definition changed and prints their version ids. A definition that was published before keeps its version. Your code is not uploaded: run it with `npm run worker` and a key with the role `worker`.
- **`logs [run]`** prints a run's events with the reasons of failures. What your handlers print stays in the output of their worker.

**Log in.** Use a bearer token (from step 2B) or the web username/password. The credential goes to the operating system's credential store: Credential Manager on Windows, Keychain on macOS, Secret Service on Linux. Linux without Secret Service uses the kernel's keyring, which forgets at a restart. `%APPDATA%\agentflow\config.json` (`~/.config/agentflow/config.json` elsewhere) holds only the profiles. Where there is no store, `login` refuses unless you pass `--insecure-storage`, which keeps the credential in that file. Credentials that earlier versions wrote there are moved out by the next command:

```powershell
"<token>" | pnpm agentflow login --token --url http://localhost:3000
pnpm agentflow login --username admin          # prompts for the password
pnpm agentflow whoami
pnpm agentflow config use prod                 # switch profiles; --profile <name> per command
```

For CI, skip the config file entirely: `AGENTFLOW_URL`, `AGENTFLOW_TOKEN`, `AGENTFLOW_PROFILE`, and `AGENTFLOW_CONFIG` override stored settings (flags beat env, env beats the profile), and the credential store is not used.

**Run the reference workflow end to end:**

```powershell
pnpm agentflow status                                    # api / database / queue health
$version = pnpm --silent agentflow workflows reference -q
pnpm agentflow runs start $version --input input.json --watch   # exits 12 at the approval gate
pnpm agentflow approvals list
pnpm agentflow approvals approve <approval-id>           # shows the proposal and its hashes, then asks
pnpm agentflow runs watch <run-id>                       # run IDs accept unique 8+ char prefixes
pnpm agentflow runs show <run-id>
pnpm agentflow runs history <run-id>                     # also: attempts, usage, sources, tools, ops
```

`approvals approve` recomputes `sha256(canonicalJson(...))` of the proposal and payload it displays and refuses to sign if they don't match the server's hashes. UNKNOWN side effects are resolved with `agentflow tools reconcile <id> --succeeded --receiver <id> --receipt <file>` or `--fail` (operator role). Irreversible commands (`runs cancel`, `approvals approve|reject`, `tools reconcile`) prompt unless `--yes`, and refuse without `--yes` when stdin is not a terminal.

**Scripting.** stdout carries only data: `--json` prints the API response body, `-q` prints only IDs, and messages go to stderr.

```powershell
pnpm --silent agentflow runs list --json | jq -r '.runs[] | select(.publicStatus=="WAITING_APPROVAL") | .id'
```

| Exit code | Meaning |
|---|---|
| 0 | Success (`watch`: run `SUCCEEDED`) |
| 1 | Generic, network, or unexpected-response error |
| 2 | Usage or validation error (bad flags, HTTP 400) |
| 3 | Not authenticated / forbidden (HTTP 401, 403) |
| 4 | Not found (HTTP 404, unknown run-ID prefix) |
| 5 | Conflict (HTTP 409) |
| 10 / 11 / 14 | `watch`: run `FAILED` / `CANCELLED` / `TIMED_OUT` |
| 15 | `watch`: run `BUDGET_EXCEEDED` (token or cost budget breached) |
| 12 | `watch`: run reached `WAITING_APPROVAL` or `NEEDS_ATTENTION` (pass `--until-terminal` to keep watching) |
| 13 | `watch`: `--timeout` elapsed |
| 130 | Interrupted (Ctrl-C); the run itself is unaffected |

### 8. Build the Public Site

`apps/site` is the public project site: a landing page built around the measured audit DEMO run, an evidence ledger for every campaign cited in §15, and condensed docs. It needs no API, database or credentials.

```powershell
pnpm dev:site        # Vite dev server on http://localhost:4190
pnpm build:site      # typecheck, static build to apps/site/dist, plus dist/404.html for GitHub Pages
```

- **Evidence is read at build time.** A Vite plugin (`apps/site/evidence/`) loads `manifest.json` and `summary.json` for exactly the campaigns cited in §15, and `evidence.jsonl` of the audit DEMO. It validates them with zod and exposes them as `virtual:evidence`. A missing campaign or a schema mismatch fails the build, and no evaluation figure is written into the page source. `tests/unit/site-evidence.test.ts` checks the derived figures against the results stated in §9.
- **Measured and simulated stay apart.** Every figure sits in a provenance panel: measured campaigns have a solid border and a "Measured" label, simulator campaigns a dashed border, muted background and a "Model output" label.
- **Hero backdrop.** The landing hero's three.js backdrop is a separate chunk loaded after the page is idle, only with WebGL and never under `prefers-reduced-motion`; a static CSS gradient renders otherwise, and the page entry bundle does not include three.js.
- **Hosting.** Set `SITE_BASE` for a sub-path, for example `$env:SITE_BASE = '/AgentFlow/'` for a GitHub Pages project site. `apps/site/vercel.json` holds the SPA rewrite for Vercel. No deployment is configured.
- **Design system.** `apps/site/DESIGN.md` records the visual system the site shares with the console through `packages/ui` (`@agentflow/ui`): tokens, type scale, components and their rules.

### 9. HTTP API Reference

The public API is under `/v1`. Its contract is an OpenAPI 3.1 document: `GET /v1/openapi.json` on a running API, or [`apps/api/openapi.v1.json`](apps/api/openapi.v1.json) in the repository. The routes and the document both come from the table in `packages/shared/src/contract.ts`.

- **Changes within `/v1` are additive.** Answers may gain fields, and values marked `x-extensible-enum` may be ones the document does not list yet, so a client must accept both. `pnpm openapi:check <git ref>` refuses other changes, and CI runs it. A field an answer holds that is not in the document is not promised.
- **Unknown input is refused.** A field or query parameter the document does not name answers `400`, so a limit with a typo in its name does not go unnoticed.
- **Older paths.** Every `/v1` route except `/v1/openapi.json` also answers without the prefix, as before, and there ignores fields it does not know. Those paths stay for one minor release after `/v1` ships. The console and the CLI use `/v1` through the SDK.
- **Not in `/v1`:** `/health` and `/ready`, signing in and accounts (`/auth/...`, `/me/...`), and what belongs to the reference workflow or the installation: `/reference-corpora/...`, `/reference-workflows/...`, `/runtime/providers`, `/runs/:id/sources` and `/runs/:id/report.pdf`.

Bodies are JSON, at most 1 MB. Paths are case-sensitive and take no trailing slash. Every response carries an `X-Request-Id`, which also appears in the server log when a request fails. The table below leaves out the prefix.

- **Public:** `/health`, `/ready`, `/v1/openapi.json`, `/auth/login`, `/auth/logout`.
- **Everything else:** needs `Authorization: Bearer <token>` or the `agentflow_session` cookie. The token is a configured credential or an API key.
- **Scopes:** a route answers `403 FORBIDDEN` unless the caller holds the scope it needs. Configured credentials and console users hold all of them, except `effects:reconcile`, which takes the `operator` role.
- **Tenant scoping:** workflows, runs, approvals and tool executions belong to one environment of one organisation; another tenant's resource answers `404 NOT_FOUND`. PostgreSQL row-level security enforces the same boundary beneath the application's own checks. A configured credential or the console administrator owns a personal organisation, created on first use, and can invite others into it. A member acts in someone else's by naming its environment in the `X-AgentFlow-Environment` header (`GET /organizations` lists the ids). An account made from an invitation starts in the organisation that invited it and has none of its own.

| Method & path | Purpose / notes |
|---|---|
| `GET /health` | Liveness: `{status:"ok"}`. |
| `GET /ready` | Readiness of PostgreSQL and the queue. Answers `503` within about two seconds when either does not respond. |
| `POST /auth/login` | `{username, password}` → sets the session cookie; `401 INVALID_CREDENTIALS` on failure; `429 TOO_MANY_LOGIN_ATTEMPTS` (with `Retry-After`) after 5 failures per IP and username, or 50 per IP, in 15 minutes. |
| `POST /auth/logout` | Deletes the session and clears the cookie. |
| `GET /auth/methods` | What the sign-in page can offer: `{signUp, passwordReset, provider}`. |
| `POST /auth/sign-up` · `POST /auth/sign-up/complete` | `{email}` → `202` whether or not the address has an account, and an email with a link that works once, for an hour · `{token, password}` creates the account. `404` unless sign-up is on, `403` for an email domain that is not allowed. |
| `POST /auth/password-reset` · `POST /auth/password-reset/complete` | `{login}`, a username or address → `202` whether or not there is such an account; mail goes only to a confirmed address · `{token, password}` sets the password and ends every session. |
| `POST /auth/oidc/start` · `GET /auth/oidc/callback` | `{url}` of the provider to send the browser to · where the provider sends it back. |
| `GET /me` | The caller's id, roles, scopes and (for sessions) username. |
| `GET /me/account` | The account behind a session: address, whether it has a password, connected provider. All `/me/` routes are for sessions only. |
| `POST /me/password` | `{currentPassword, newPassword}`. Ends every other session. `403 WRONG_PASSWORD` if the current one is wrong. |
| `POST /me/email` · `POST /me/email/confirm` | `{email, currentPassword}` sends a link to the new address · `{token}` from that link, sent by the same account, stores it. |
| `POST /me/provider/connect` · `POST /me/provider/disconnect` | `{currentPassword}`. Connecting answers with the `{url}` to go to. |
| `POST /api-keys` · `GET /api-keys` | Issue a key: `{name, role or scopes, reviewerRoles?, expiresAt?}`. Roles: `viewer`, `developer`, `operator`, `reviewer`, `admin`, and `worker`, which can only run remote steps. The answer's `token` is shown only once. Nobody can grant more than they hold · list the environment's keys, without secrets. Both need `keys:manage`. |
| `POST /api-keys/:id/rotate` | Replace a key with one that grants the same: `{overlapMs?}` is how long the old one keeps working (default one day, at most seven, `0` = not at all). Needs `keys:manage`. |
| `DELETE /api-keys/:id` | Revoke a key from the next request on. Keys it created stay valid. Needs `keys:manage`. |
| `GET /organizations` | Where the caller can act: each organisation with their role and its environments, and the current one. Not for API keys. |
| `POST /invitations` · `GET /invitations` | Invite someone: `{name, role, reviewerRoles?, expiresInMs?}` (default a week, at most 30 days). `name` is a note on whom it is for. The answer's `token` is shown only once and works once; pass it on yourself, as AgentFlow does not email invitations. Nobody can grant more than they hold · list the open ones. Both need `members:manage`. |
| `DELETE /invitations/:id` | Revoke an open invitation. Needs `members:manage`. |
| `POST /auth/accept-invitation` | Create an account from an invitation: `{token, username, password}`, password of at least 12 characters. Needs no login; sign in afterwards. |
| `POST /invitations/accept` | Accept with a login that already exists: `{token}`. Not for API keys. |
| `GET /members` | The owner and the members. Needs `members:manage`. |
| `PATCH /members/:id` | Change a member: `{role, reviewerRoles}`, both required. If that takes something away, invitations they left open are revoked and `activeKeys` names the API keys they created that still work. Needs `members:manage`. |
| `DELETE /members/:id` | Remove a member from the next request on, with the same answer. `?revokeKeys=true` revokes those keys as well. Needs `members:manage`. |
| `POST /webhook-endpoints` · `GET /webhook-endpoints` | Have events sent to an address: `{url, events?, description?, enabled?}`. The answer's `secret` is shown only once. This and the routes below need `webhooks:manage`; see [Webhooks](#webhooks). |
| `PATCH /webhook-endpoints/:id` · `DELETE /webhook-endpoints/:id` | Change or delete an endpoint. |
| `POST /webhook-endpoints/:id/rotate-secret` | Replace the secret: during `{overlapMs?}` (default one day, at most seven) deliveries are signed with both. |
| `POST /webhook-endpoints/:id/test` | Send a `webhook.test` event. |
| `GET /webhook-endpoints/:id/deliveries` | What was sent and how it went, newest first: `status` (`PENDING`, `SUCCEEDED`, `DEAD`), `limit`, `cursor`. |
| `POST /webhook-deliveries/:id/redeliver` | Send an event again. |
| `GET /audit-log` | Sign-ins, refused requests, and changes to keys, members and webhooks in the environment, newest first: `limit`, `cursor`. Needs `audit:read`. |
| `GET /runtime/providers` | Providers advertised by workers in the last 30 s. Advisory only. |
| `GET /reference-corpora/cloud-comparison-v1` | The fixed corpus manifest. |
| `POST /reference-workflows/cloud-comparison` | Ensures the reference workflow version: `{mode: "scripted"\|"live", provider?, model?, reviewerRole?, approvalExpiresAfterMs?, context: "minimal"\|"full"}`. `201` when created, `200` when it already existed. |
| `POST /workflows` · `GET /workflows` | Create `{name, description?}` (owner = caller) · list your workflows. |
| `GET /workflows/:id` | A workflow with its versions. |
| `POST /workflows/:id/versions` | Register an immutable version `{version?, definition}`. Without `version`, answers with the version that has this definition, or registers the next number. A duplicate `version` or definition answers `409`. |
| `POST /runs` | Start a run: `{workflowVersionId, input, creationKey?, deadlineMs?, retryPolicy?, maxTokens?, maxCostUsd?}`. Repeating a `creationKey` with the same body returns the same run; a different body answers `409`. |
| `GET /runs` | List runs: `limit` (1–100, default 50), `cursor` or `offset`, `status` (comma-separated public statuses), `workflowId`, `from`, `to`. The answer's `nextCursor` (null on the last page) continues the listing at the same cost however long the history is. `total` stops counting at 10,000, and `totalCapped` says when it did. Each run carries billed `inputTokens`/`outputTokens` and the tokens it saved, `savedByReplayTokens` (journal replays) and `savedByCacheTokens` (response-cache hits), summed from `harness_replays`, never estimated. |
| `GET /runs/:id` | Run state, including its public status and steps. |
| `GET /runs/:id/history` · `/attempts` · `/approvals` · `/tool-executions` · `/harness-operations` · `/sources` | Audit events, attempts with epochs, approvals, side-effect records, journalled LLM and tool operations, and the corpus sources used. |
| `GET /runs/:id/usage` | Usage records, replays and a summary: billed tokens, journal and cache savings, budget. |
| `POST /runs/:id/pause` · `/resume` · `/cancel` | Run control, applied at operation boundaries. A step already running when you pause finishes and is kept, including its model and tool calls; the run then parks as `PAUSED`. Cancelling discards the running step's result. |
| `GET /limits` | The environment's limits, how much of each is in use, and whether it has separate approvers. Read-only: the operator sets them with `pnpm limits`. |
| `GET /usage` | Owner-wide usage per UTC day: `from`/`to`, default last 30 days, at most 92 days. |
| `GET /approvals` | Pending, unexpired approvals your roles can decide (`runId` to filter). `decisionBlocked` says why you may not decide one, or is `null`. |
| `POST /approvals/:id/decisions` | `{decisionRequestId, decision: "APPROVE"\|"REJECT", proposalHash, payloadHash}`. Needs the approval's reviewer role, and someone other than the run's starter where the environment has separate approvers (`403` otherwise). Resubmitting the same `decisionRequestId` replays the result. |
| `POST /tool-executions/:id/reconcile` | Resolve an `UNKNOWN` effect: `{resolution: "CONFIRM_SUCCEEDED"\|"FAIL_FINAL", receiverId?, receipt?}` (both required to confirm). For a remote step, the receipt becomes the step's output. Needs the `operator` role; the audit event records who decided. |
| `POST /step-attempts/claim` | For your own workers: `{workerId, handlers, leaseMs?}` claims the oldest ready remote step with one of the handlers. Answers `{step}`, or `{step: null}` when there is none or the environment runs as many steps as it may. |
| `POST /step-attempts/:id/heartbeat` · `/complete` · `/fail` | Keep the claim: `{leaseMs?}` · finish the step: `{output}`, which may be repeated · report a failure: `{message, retryable, code?, retryAfterMs?, effect?}`. `409` means the claim is lost: stop. `403` means another key claimed it. All four need `steps:execute`. |

| Status | When |
|---|---|
| `400 VALIDATION_ERROR` | A body or query that fails validation, or a malformed id in the path. |
| `400 INVALID_REQUEST_BODY` | Malformed JSON. |
| `401 UNAUTHENTICATED` | Missing, unknown or expired credentials. |
| `429 TOO_MANY_LOGIN_ATTEMPTS` | Too many failed logins from this client for this username; see `Retry-After`. |
| `429 RATE_LIMITED` | More than `AGENTFLOW_MAX_REQUESTS_PER_MINUTE` requests from one caller, or too many account emails, links or password checks; see `Retry-After`. |
| `429 QUOTA_EXCEEDED` | The environment has as many open runs as it may, has used its tokens for the day, or `maxTokens` is above `AGENTFLOW_MAX_RUN_TOKENS`. |
| `503 OVERLOADED` | Too many password checks or PDF renders are waiting. |
| `503 UNAVAILABLE` | PostgreSQL did not answer in time or is restarting; retry after `Retry-After` seconds. Repeat a `POST /runs` under the same `creationKey`. |
| `403 FORBIDDEN` | Missing the role a decision or reconciliation needs, deciding on a run you started where the environment has separate approvers, or settling a step that another key claimed. |
| `404 NOT_FOUND` | Not found, or owned by someone else. |
| `409 CONFLICT` | State conflicts: a terminal run, a resolved approval, hash mismatch, a reused creation key or decision id, a duplicate immutable identity. |
| `413 PAYLOAD_TOO_LARGE` | A body over 1 MB. |

#### Running your own steps

A step of kind `REMOTE` runs in a process of yours, which asks AgentFlow for work. AgentFlow never calls you and never sees your secrets.

```json
{ "steps": [
  { "key": "total", "kind": "REMOTE", "handler": "order-total", "effectClass": "PURE", "timeoutMs": 60000 }
] }
```

- **Input and output.** The first step gets the run's input, and each later one the output of the step before. The output is a JSON object.
- **`effectClass`** says whether the step may run again after its worker disappears. `PURE`, `REPEATABLE_READ` and `RECEIVER_IDEMPOTENT_WRITE` are retried. `UNSAFE_WRITE` is not: the run waits until an operator says what happened. If such a step fails before it sent anything, report `"effect": "NONE"`, and it may be retried.
- **Leases.** A claim holds for `leaseMs` (one minute by default) and each heartbeat renews it. `timeoutMs` limits the whole attempt. When a heartbeat answers `409`, stop: another worker may have the step.
- **Nobody claims it.** The step then waits until the run's deadline, five minutes unless `deadlineMs` says otherwise.

A worker needs an API key with the role `worker`:

```bash
curl -X POST http://localhost:3000/v1/api-keys -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" -d '{"name": "my worker", "role": "worker"}'
```

Write it with the TypeScript SDK (below), or speak the four `/step-attempts` operations from any language. [`examples/remote-worker.mjs`](examples/remote-worker.mjs) does that without dependencies: `AGENTFLOW_TOKEN=<the key> node examples/remote-worker.mjs`.

#### TypeScript SDK

`packages/sdk` holds a typed client for `/v1`, workflow definitions and a worker. It has no dependencies and needs Node 24. It is not published, and its name `@agentflow/sdk` is a placeholder. `pnpm sdk:pack` builds the package, which you then install in your project:

```bash
pnpm sdk:pack --pack-destination /path/to/my-project
cd /path/to/my-project && npm install ./agentflow-sdk-0.1.0.tgz
```

```ts
import { AgentFlowClient, defineWorkflow, StepError } from "@agentflow/sdk";
import { Worker } from "@agentflow/sdk/worker";

const orders = defineWorkflow<{ cents: number[] }>({ name: "orders" })
  .step({ handler: "order-total", effectClass: "PURE", run: ({ cents }) => ({ total: cents.reduce((sum, value) => sum + value, 0) }) })
  .approval({ key: "review", reviewerRole: "reviewer", expiresAfterMs: 3_600_000 })
  .step({
    handler: "order-charge",
    effectClass: "RECEIVER_IDEMPOTENT_WRITE",
    async run({ total }, { idempotencyKey, signal }) {
      const response = await fetch("https://payments.example.com/charges", {
        method: "POST", headers: { "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ total }), signal,
      });
      if (response.status === 402) throw new StepError("Card declined", { code: "CARD_DECLINED", retryable: false });
      if (!response.ok) throw new Error(`Payment failed: ${response.status}`); // tried again
      return { charged: total };
    },
  });

// With a key that may publish and start runs (role `developer`):
const client = new AgentFlowClient({ baseUrl: "http://localhost:3000", token: process.env.AGENTFLOW_TOKEN });
const workflow = await client.createWorkflow({ name: orders.name });
const version = await client.createWorkflowVersion(workflow.id, { definition: orders.definition });
await client.createRun({ workflowVersionId: version.id, input: { cents: [100, 250] }, creationKey: "order-17" });

// In the worker process, with a key of the role `worker`:
await new Worker({ client, workflows: [orders] }).run();
```

- **Client.** One method per operation, named as in the OpenAPI document. A failure throws an `AgentFlowError` with `status`, `code`, `details` and `requestId`; `status` is 0 when there was no answer. The client repeats nothing by itself. Give `createRun` a `creationKey` to be able to send it again.
- **Steps.** Each step's input has the type that the step before returned. That is a compile-time promise, not a check: whoever starts a run chooses its input. `handler` names code for the whole environment, so two workflows must not use one name for different code. `builtIn` adds a step that AgentFlow's workers run, such as an `AGENT`.
- **Failures.** An error is tried again while attempts are left. A `StepError` can say otherwise. If an `UNSAFE_WRITE` fails, the run waits for an operator, unless the handler throws a `StepError` with `effect: "NONE"` because it knows that nothing was sent.
- **Lost claims.** `signal` fires when the step is no longer this worker's, for example because the run was cancelled. Pass it on to whatever the handler waits for.
- **Shutdown.** On SIGINT or SIGTERM a worker finishes the step in hand and takes no other. `handleSignals: false` leaves the signals to you; call `stop()`. A worker runs one step at a time, so start several to run more.

[`examples/sdk-worker.ts`](examples/sdk-worker.ts) is a complete one.

#### Webhooks

AgentFlow can tell your server when a run ends or waits for someone. The operator turns this on by setting `AGENTFLOW_WEBHOOK_KEY` to at least 32 random characters, for example from `openssl rand -hex 32`.

```ts
import { createServer } from "node:http";
import { AgentFlowClient, verifyWebhook, WebhookVerificationError } from "@agentflow/sdk";

// Once, with a login or key that holds `webhooks:manage` (role `admin`). Keep the secret.
const client = new AgentFlowClient({ baseUrl: "http://localhost:3000", token: process.env.AGENTFLOW_TOKEN });
const { secret } = await client.createWebhookEndpoint({ url: "https://example.com/hooks/agentflow", events: ["run.failed", "approval.requested"] });

createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  try {
    const event = await verifyWebhook(Buffer.concat(chunks), request.headers, process.env.AGENTFLOW_WEBHOOK_SECRET!);
    console.log(event.id, event.type, event.data.runId);
    response.writeHead(204).end();
  } catch (error) {
    response.writeHead(error instanceof WebhookVerificationError ? 400 : 500).end();
  }
}).listen(8080);
```

- **Events.** `run.succeeded`, `run.failed`, `run.cancelled`, `run.timed_out`, `run.budget_exceeded`, `run.needs_attention` (an external write must be reconciled) and `approval.requested`. Without `events`, an endpoint gets all of them. They carry ids and states, never a run's input or output: ask the API for those.
- **Delivery.** At least once, in no fixed order. Remember `event.id` and skip what you have handled. Answer 2xx within 10 seconds and do slow work afterwards. Anything else, a redirect included, is tried again seven times over about 28 hours; then the delivery is `DEAD` until you ask for it again.
- **Signatures** follow [Standard Webhooks](https://www.standardwebhooks.com), so its libraries work in other languages. Verify the body as received, before parsing it.
- **Addresses** must use https on port 443 or 8443 and lead to the public internet. To try a server on your own machine, use a tunnel.
- **The operator's key.** Secrets are derived from it and not stored. If it changes, deliveries fail with `SIGNING_KEY_CHANGED` until each endpoint's secret is rotated.
- An environment can have 10 endpoints. An endpoint keeps working after whoever created it has left, so check the list when an administrator leaves.

### 10. Plugins

A plugin adds code to AgentFlow's own workers. It runs in their process with all their rights, so install only code you trust as much as AgentFlow itself. Customers' code belongs in `REMOTE` steps (section 13.9). [examples/plugin.mjs](examples/plugin.mjs) is a complete one.

| Part | What it adds |
|---|---|
| `providers` | Model providers for agent steps |
| `tools` | Tools a model may call, once a step lists them in `allowedTools`. They can only read (`PURE` or `REPEATABLE_READ`) |
| `steps` | Handlers for `DETERMINISTIC` steps. They may run more than once |
| `writes` | Handlers for `TOOL` steps, which write to another system |
| `references` | Ready-made workflows with a set-up route |

`AGENTFLOW_PLUGINS` lists them, comma-separated: package names installed with the apps, or absolute paths. **Give the API and every worker the same list.** The API refuses to publish a workflow that names something not installed, and a worker without the handler fails the step. A plugin that cannot be loaded stops the process from starting. Unset, the list holds `@agentflow/research` (the reference workflow) outside production and nothing in production; `none` empties it.

**Writes** must declare three things:

- `effectClass`: `RECEIVER_IDEMPOTENT_WRITE` is sent again after an error, under the same `idempotencyKey`. `UNSAFE_WRITE` is never sent again; after any error the run waits for someone to reconcile it, unless the handler throws `WriteNotSentError`.
- `requiresApproval`: if true, the step before must be an approval, and only the exact payload that was approved is sent.
- `destinations`: the host names it may reach.

**Requests** made with the `fetch` a tool or write is given go over HTTPS to its `destinations` only, never to a private address, and do not follow redirects. A model chooses a tool's arguments, so use this `fetch` and not the global one: nothing stops trusted code from using the global one. A tool's result may be at most 256 KiB unless it sets `maxResultBytes`.

A provider from a plugin must also be in `AGENTFLOW_ALLOWED_MODELS` in production.

### 11. Other Environment Variables

The runtime variables are in `.env.example`, including the per-caller limits (`AGENTFLOW_MAX_*`), the model allowlist (`AGENTFLOW_ALLOWED_MODELS`), `AGENTFLOW_TRUST_PROXY`, which must be set when the API runs behind a reverse proxy, and the database limits (`DATABASE_*`). Give a worker a `DATABASE_POOL_MAX` above its `WORKER_CONCURRENCY`, because lease renewals need connections too. `WORKER_ID` is a prefix: each process adds a random suffix, so two workers with the same setting stay distinct. These are read by the tools around the runtime, and are listed there as comments:

**Limits per environment.** Ready steps are shared between environments whatever the length of their backlogs. Three limits have an installation-wide default, and `pnpm limits <environment id>` gives one environment other values:

| Limit | Default | `pnpm limits` option | When it is reached |
|---|---|---|---|
| Open runs | `AGENTFLOW_MAX_OPEN_RUNS` (100) | `--open-runs` | New runs are refused with 429 |
| Steps running at once | `AGENTFLOW_MAX_RUNNING_STEPS` (unlimited) | `--running-steps` | Further steps wait. Set it below the number of worker slots, or one environment's long steps can hold them all |
| Billed tokens per UTC day | `AGENTFLOW_MAX_DAILY_TOKENS` (unlimited) | `--tokens-per-day` | New runs with agent steps are refused, and a running one stops as `BUDGET_EXCEEDED` before its next model call. Calls already in flight finish, so use can end slightly above it |

The API and every worker must have the same defaults.

**Separate approvers.** `pnpm limits <environment id> --separate-approvers on` stops whoever started a run from approving or rejecting its steps. An API key counts as the person who issued it. The starter can still cancel the run. This is off by default, and needs a second person with the reviewer role. Runs started before migration 0025 do not record who started them, so while this is on nobody can decide their approvals: cancel them and start them again.

| Variable | Used by | Default |
|---|---|---|
| `EVALUATION_DATABASE_URL` | evaluation runner | `…/agentflow_acceptance_eval` |
| `EVALUATION_REDIS_URL` | evaluation runner | `redis://localhost:6379` |
| `DBOS_SYSTEM_DATABASE_URL` | DBOS reference runner | `…/agentflow_reference_eval` |
| `AGENTFLOW_API_PORT` | evaluation runner | 3000 for DEMO, otherwise a free port |
| `AGENTFLOW_DEMO_TOKEN` | evaluation runner | a fixed, publicly known demo token (DEMO) |
| `AGENTFLOW_WEB_PORT`, `AGENTFLOW_API_PROXY_TARGET` | console dev server | `4173`, `http://127.0.0.1:3000` |
| `VITE_API_BASE_URL` | console (browser) | `/api` |
| `API_HOST` | API | all interfaces; `pnpm demo` sets `127.0.0.1` |
| `AGENTFLOW_WEB_URL` | API: links in emails, sign-in through a provider, and report PDFs (`GET /runs/:id/report.pdf` renders the console's `/runs/:id/report` page in headless Chromium) | `http://localhost:4173` outside production; unset in production, so the console falls back to the browser's print dialog |
| `SITE_BASE` | public site build | `/` |
| `AGENTFLOW_URL`, `AGENTFLOW_TOKEN`, `AGENTFLOW_PROFILE`, `AGENTFLOW_CONFIG` | CLI | stored profile; `http://localhost:3000` |

---

## 14. Evaluation Commands

Real campaigns need PostgreSQL databases ending in `_eval` (see Getting Started). The DEMO binds the API to port 3000.

```powershell
# 1. Real acceptance DEMO (nine-step cloud comparison with crash recovery)
pnpm eval:demo

# 2. Run the primary real evaluation matrix (B0, B1, A1 across E0–E7)
node --import tsx packages/evaluation/src/real-runner.ts --systems B0,B1,A1 --scenarios E0,E1,E2,E3,E4,E5,E6,E7 --trials 5 --lease-ms 1000 --output evaluation-results/real-primary-matrix

# 3. Run the targeted A0 ablation (E0, E5, E6)
node --import tsx packages/evaluation/src/real-runner.ts --systems A0 --scenarios E0,E5,E6 --trials 5 --lease-ms 1000 --output evaluation-results/real-a0-ablation

# 4. Run the matched DBOS reference campaign
pnpm eval:dbos

# 5. SIMULATOR: E5 model sweep (4,000 simulated trials)
node --import tsx packages/evaluation/src/cli.ts --systems B0,B1,A0,A1 --scenarios E5 --trials 1000 --output evaluation-results/e5-safety-1000

# 6. SIMULATOR: checkpoint granularity model (900 simulated trials)
node --import tsx packages/evaluation/src/cli.ts --systems A1 --scenarios E0,E1,E5 --granularity 1,2,4 --trials 100 --output evaluation-results/granularity-ablation

# 7. Live Google Gemini provider validation (requires GEMINI_API_KEY)
pnpm validate:gemini

# 8. Token-efficiency matrix (scripted, no cost): every system on the token-critical scenarios
node --import tsx packages/evaluation/src/real-runner.ts --systems B0,B1,A1,A1-nojournal,DBOS,C1,C2 --scenarios E0,E2,E2B,E8 --trials 3 --context minimal --output evaluation-results/scratch-token-matrix

# 9. Repeated-run cache scenario
node --import tsx packages/evaluation/src/real-runner.ts --systems A1,A1-cache,DBOS --scenarios R1 --trials 3 --context minimal --output evaluation-results/scratch-r1

# 10. Live campaigns: project first, then run under a hard token ceiling
node --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --dry-run
node --import tsx packages/evaluation/src/real-runner.ts --provider groq --systems A1,DBOS,C1,C2 --scenarios E2,E2B,E8 --trials 30 --context minimal --max-campaign-tokens 400000 --min-trial-interval-ms 2000

# 11. Regenerate token-report.md and summary.json tokenSummary for any campaign directory
pnpm eval:token-report evaluation-results/scratch-token-matrix

# 12. Load and fault harness: measures the service targets in ARCHITECTURE.md section 8 (needs Docker only)
pnpm eval:load --output evaluation-results/scratch-load
pnpm eval:load --only crashes --crashes 10000 --output evaluation-results/scratch-crashes
```

The load harness starts its own PostgreSQL and Redis containers, runs the real API and worker as separate processes, and removes the containers afterwards. `--help` lists the options. It writes `report.md` (each target, met or missed) and `report.json` (every sample). The recorded results are in [ARCHITECTURE.md](ARCHITECTURE.md#8-service-targets). `--node-image <image>` runs the API and workers as containers beside the database instead of on the host.

Every campaign writes `token-report.md`: per system and scenario, it gives billed tokens per successful run, repeated tokens per run (95% bootstrap CI), repeated calls, duplicates, committed re-executions, recovery p50/p95, and journal/cache savings kept separate. It also writes a generated headline sentence per scenario that states ties and losses plainly. Scripted campaigns are labelled as estimated token counts, never as billed usage.

### Token proof: AgentFlow vs naive agent scripts

`pnpm eval:token-proof` tests one claim with provider-reported usage only: **AgentFlow does not make an individual LLM call cheaper; it eliminates tokens spent re-executing work that already completed** (crash restarts, retries after a call already succeeded, duplicate triggers) and context bloat.

```powershell
# 1. Project tokens, wall-clock at the TPM limit and N0-history's largest request (fails if it cannot fit)
pnpm eval:token-proof --dry-run
# 2. Free rehearsal on the scripted provider: every output is stamped NOT PROOF
pnpm eval:token-proof --smoke --provider scripted
# 3. The live proof (Groq by default; --provider gemini works too) under a hard ceiling
pnpm eval:token-proof --max-campaign-tokens 900000
# 4. Re-derive every figure offline from the evidence, without spending tokens
pnpm eval:token-proof:verify evaluation-results/scratch-token-proof-<date>-<id>
```

- **Matrix:** E0 (negative control) for A1, N0, N0-history, N1, DBOS, C1 and C2; E1, E2B, E9, D1 and D1-concurrent for A1, N0, N1, DBOS, C1 and C2. Trials: `--trials` (default 3), `--trials-e0` and `--trials-e9` (default 5); `--systems`/`--scenarios` take a subset.
- **Real usage only:** every `provider-result` keeps the provider's raw usage payload and request id. A trial with any call lacking provider-reported usage is `INVALID_USAGE`: it is listed in the report and rerun until each cell has n valid trials. Genuine failures are outcomes and are never rerun.
- **Pacing:** a campaign-wide tokens-per-minute pacer (`--tpm-limit`, default 7,000 for Groq) reserves each call's tokens under a PostgreSQL advisory lock, so concurrent processes can never jointly exceed it. Pacing waits are excluded from latency.
- **Outcome equivalence:** one validator (schema, citations, non-empty analyses, untruncated calls) is applied to every system's published report; savings are not compared for cells that fail it.
- **Report (`token-proof.md`/`.json`):** E0 first as the negative control, with A1-vs-N0 per-call parity (identical input tokens; output difference with a bootstrap interval, the only interval in the report); context bloat (N0-history minus N0 input on the same call); waste per failure as deterministic counts with min/max, A1 against each baseline with ties stated; expected savings per run = P(failure) × work completed before that failure, with P(failure) shown as an input, never as a measurement. Rate limits (429) are reported as not a token-waste category, since they are unbilled.
- **Reproducibility:** the manifest pins SHA-256 hashes of `evidence.jsonl` and `results.jsonl`, the naive script's hash and the source revision. `eval:token-proof:verify` checks the hashes, re-derives every usage figure from the provider's raw payload, and recomputes the report exactly.

---

## 15. Evidence

The cited campaign directories under [`evaluation-results/`](evaluation-results/) are tracked in git; other local scratch runs are ignored.

Real (measured):
- **[`real-1791004304094-c27bb567/`](evaluation-results/real-1791004304094-c27bb567/):** original acceptance DEMO.
- **[`real-demo-audit-20261004/`](evaluation-results/real-demo-audit-20261004/):** DEMO re-run during the final audit.
- **[`real-primary-matrix/`](evaluation-results/real-primary-matrix/):** 120 primary trials.
- **[`real-a0-ablation/`](evaluation-results/real-a0-ablation/):** 15 A0 ablation trials.
- **[`real-dbos-reference/`](evaluation-results/real-dbos-reference/):** 25 DBOS reference trials.
- **[`real-tool-research/`](evaluation-results/real-tool-research/):** 120 multi-call workload trials (scripted; `token-report.md` has the per-system table). Its manifest records revision `f23f20e` plus uncommitted changes (the diff hash covers tracked files only, not the then-new `tool-research.ts`); the code that ran was committed without further edits as `afc1a46`.

Simulated (modelled):
- **[`e5-safety-1000/`](evaluation-results/e5-safety-1000/):** 4,000-trial E5 model sweep.
- **[`granularity-ablation/`](evaluation-results/granularity-ablation/):** 900-trial granularity model.

Real campaign directories contain `manifest.json` (source revision, hash of the uncommitted diff, hardware, corpus hash, seed, policy), `results.jsonl`/`results.csv` (per-trial measurements), `summary.json` (Wilson intervals, paired bootstrap differences), `evidence.jsonl` (raw boundary events, receiver rows, runtime snapshots), and `process.log`. Simulator directories contain `manifest.json`, `results.jsonl`/`results.csv`, `summary.json`, and `metrics.prom`.

---

## 16. Status

- **TypeScript AgentFlow Runtime:** **IMPLEMENTED & EVALUATED (MVP scope)**  
  Durable state machine, outbox dispatch, lease fencing, dual session-cookie and Bearer token auth, role-gated approvals, Google Gemini (`gemini-3.5-flash`) and Groq (`openai/gpt-oss-120b`) provider adapters, receiver contracts, and the `agentflow` terminal CLI are implemented and covered by 529 unit and 271 integration tests (plus 6 opt-in live-provider tests), a clean typecheck, and a clean build.
- **Evaluation Artifacts:** **REAL SMALL-SAMPLE CAMPAIGNS + LABELLED SIMULATIONS**  
  Real process campaigns (280 trials plus two DEMO runs) and seeded simulator sweeps (4,900 modelled trials), reported separately.
- **Python Execute → Remember → Control Prototype:** **UNIMPLEMENTED / CONCEPTUAL**  
  The Python prototype remains a conceptual research design documented in early design notes; zero Python code exists in this repository.

---

## 17. Licence

AgentFlow is licensed under the [Apache License 2.0](LICENSE). A few files come from other projects under their own licences, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
