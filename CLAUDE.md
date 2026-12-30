# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AgentFlow is a durable workflow runtime for AI agents (TypeScript, pnpm monorepo). PostgreSQL is the single source of truth; Redis/BullMQ is only transport. It is also a research artifact: `evaluation-results/` holds evidence cited by the README, so claims in docs must stay consistent with that evidence (real measured campaigns vs. seeded simulator output are always labelled separately — never conflate them).

## Commands

Requires Node 24+, pnpm 11.9, and Docker for PostgreSQL 17 + Redis 7.

```bash
pnpm install
docker compose up -d postgres redis   # fresh volume also creates agentflow_test etc. (infra/docker/init)
pnpm db:migrate                        # applies packages/db/migrations/*.sql in name order
pnpm limits <environment id>            # show or set one environment's limits and separate approvers (operator only; talks to PostgreSQL)
pnpm reset-password <username>          # print a one-time link that sets a new password (operator only)
pnpm openapi                            # after changing the /v1 contract: regenerate apps/api/openapi.v1.json and packages/sdk/src/generated.ts
pnpm openapi:check <git ref>            # fail if either file is stale, or the document breaks /v1 clients of the one at <git ref>
pnpm sdk:pack                           # compile packages/sdk and pack it as a tarball (never publish it)
pnpm cli:pack                           # the same for apps/cli, bundled into one file
pnpm dev:api                           # Express API :3000 — needs AGENTFLOW_AUTH_CREDENTIALS or AGENTFLOW_ADMIN_PASSWORD; applies pending migrations on start
pnpm dev:worker                        # BullMQ worker
pnpm dev:web                           # Vite dashboard :4173, proxies /api -> :3000
pnpm dev:site                          # public project site :4190 (static; no API needed)
pnpm build:site                        # site typecheck + vite build + dist/404.html; SITE_BASE sets a sub-path
pnpm agentflow <command>               # terminal CLI (apps/cli) against a running API; see README §13.7
pnpm demo                              # presenter-paced live demo on an isolated offline stack (apps/demo); --auto / pnpm demo:check = unattended rehearsal
pnpm typecheck                         # per-package tsc --noEmit
pnpm build                             # same as typecheck for most packages; web and site also run vite build
```

Tests (Vitest, run from repo root; no vitest config file):

```bash
pnpm test                                          # unit + integration; live-provider tests are skipped
pnpm test:gemini-live / pnpm test:groq-live        # opt-in live tests (--mode live, or AGENTFLOW_LIVE_TESTS=1); spend tokens
pnpm test:integration                              # needs live Postgres + Redis
pnpm exec vitest run tests/unit/harness.test.ts          # single file
pnpm exec vitest run tests/unit/harness.test.ts -t "provider adapters"   # single test/describe by name
```

Console smoke tests: `pnpm test:e2e` (Playwright, uses the installed Google Chrome via `channel: "chrome"`). `tests/e2e/stack.ts` starts its own API (:3100), worker and Vite (:4180) on `agentflow_e2e_test` + Redis DB 1, so it never touches dev data. Spec files are `*.e2e.ts` so Vitest ignores them. `pnpm screenshots` regenerates `docs/screenshots/` (scripted provider, with an injected E2B worker crash).

Integration tests use `TEST_DATABASE_URL` (default `.../agentflow_test`) and **truncate it** — they refuse any database whose name doesn't end in `_test`/`-test`.

Config is read from `process.env` via zod in `packages/config`, which loads `.env` itself on import (`process.loadEnvFile`, trying `.env`, `../../.env`, `../.env`). `.env.example` lists the runtime variables plus a commented block of the evaluation, web, site and CLI ones (also in README §13.11). `LEASE_HEARTBEAT_MS` must be < `OPERATION_LEASE_MS`. `AGENTFLOW_AUTH_CREDENTIALS` is a JSON array of `{id, tokenHash (sha256 hex), roles}` — see README §13 for a generator one-liner.

Evaluation: `pnpm eval:demo` (one real A1 run with crash recovery), `pnpm eval:run` / `pnpm eval:dbos` (real multi-process campaigns), `pnpm eval:simulate` (seeded simulator). Full campaign invocations are in README §14. `pnpm eval:load` (`packages/evaluation/src/load/`) measures the service targets of ARCHITECTURE.md section 8 on containers and processes of its own; recorded results are in that section.

## Architecture

No package is compiled for use in the workspace: every package's `exports` points at `src/index.ts` and everything runs through `tsx`. Only `packages/sdk` and `apps/cli` are also compiled, for their tarballs (`publishConfig`). Strict ESM with `NodeNext` resolution, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`.

Execution pipeline:

```
API (apps/api) --short txn--> Postgres (runs, operations, attempts, checkpoints, outbox)
  outbox dispatcher (apps/api/src/outbox.ts) --> BullMQ job = operation reference only
  worker (apps/worker) --> re-checks eligibility in Postgres, fenced lease claim
     --> harness (packages/harness) --> provider / tool
     --> single txn: result + attempt + operation status + checkpoint + successor + outbox row
  scheduler (apps/api/src/scheduler.ts) --> repairScheduling(): expired leases, due retries,
     run deadlines, rebuilding lost queue deliveries from Postgres
```

Key invariants to preserve when editing:

- **Queue delivery never authorizes execution.** Workers must claim via `claimOperation` in Postgres; a Redis flush must be recoverable from DB state alone.
- **Fencing epochs**: completions/renewals carry the lease epoch; stale workers' commits are rejected. Any new commit path must take the claim through `lockClaim` in `fence.ts`, naming the run control values it accepts; never write the predicate by hand.
- **All state transitions live in `packages/runtime/src/`**, one module per concern: `runs` (creation, listing), `claims`, `completion`, `failure`, `control` (pause, resume, cancel), `approvals`, `separation` (who may not decide a run's approvals), `effects` (external writes, reconciliation), `remote` (steps on customers' own workers), `harness-ops` (journalled LLM and tool calls), `repair` (scheduling recovery), `usage` (budgets), `limits` (per environment), `api-keys`, `members` (members, invitations), `accounts` (console accounts, emailed links, provider identities), `grants` (who may hand out what), `audit-log`, `core` and `errors`. `index.ts` only lists the public exports. Apps are thin wrappers around these functions; put new domain logic there, not in route handlers.
- **Error classes** drive retries: `TRANSIENT` (backoff + jitter), `PERMANENT`, `TIMEOUT`, and `UNKNOWN` for ambiguous external writes (`classifyOperationError`).
- **Side-effect contracts**: `RECEIVER_IDEMPOTENT_WRITE` derives a deterministic idempotency key from the workflow envelope; `UNSAFE_WRITE` outcomes after a crash go to `UNKNOWN` with a `RECONCILIATION` wait reason (resolved via `POST /tool-executions/:id/reconcile`, operator role) — never auto-resend.
- **Budgets** (`maxTokens` / `maxCostUsd`) are enforced by `enforceRunBudget` under the lease fence from persisted `usage_records` only. A breach terminates the run (`BUDGET_EXCEEDED`, via the shared `terminateRun`) inside that transaction; the worker then returns without `settleOperationFailure` or `completeOperation`.
- **Limits per environment** (`max_open_runs`, `max_running_steps`, `max_tokens_per_day` on `environments`, NULL = the installation's default) are enforced in PostgreSQL: at run creation, in `claimOperation`, and in `enforceRunBudget`. No API route may set them (`pnpm limits` does): an environment's administrator would raise their own.
- **Separate approvers** (`environments.separate_approvers`, off by default, set only by `pnpm limits`): whoever started a run may not decide its approvals, and an API key counts as everyone behind it (`separation.ts`). Every new way to start a run must pass `startedBy`, and every new way to decide must go through `decideApproval`. A run without a known starter can be decided by nobody while this is on.
- **Fair dispatch** (`apps/api/src/outbox.ts`): BullMQ is first in, first out, so whatever is in it delays everyone after it. The dispatcher keeps it short and leaves the backlog in the outbox; `dispatchOnce` therefore does not publish everything that is due. An unpublished outbox row is normal, not a fault. A refused claim must go through `dispatchNextGeneration`, because the queue ignores a job id it has seen.
- **Remote steps** (`kind: "REMOTE"`, `remote.ts`, `/v1/step-attempts/...`) run on customers' workers. They go through the same `claim`, `lockClaim`, `commitCompletion` and `commitFailure` as our own, inside `withTenantTransaction`. They have no outbox row, so any new way to make a step ready goes through `queueDelivery`, which skips them; `claimOperation` and lost-delivery repair leave them alone. An attempt belongs to the principal in `step_attempts.claimed_by`. A write class is recorded as in flight by the claim, because we never see the send. `examples/remote-worker.mjs` is the reference client and must stay free of dependencies; `tests/integration/remote-steps.test.ts` kills it in mid-step. The SDK's `Worker` follows it: change both together.
- **Plugins** (`packages/plugins`, `AGENTFLOW_PLUGINS`; ARCHITECTURE.md, Decision 14) are the operator's code, loaded into the API and the workers by `loadPlugins`; tenants' code only ever runs as `REMOTE` steps. `apps/*` must not import `@agentflow/research`: it is a plugin, loaded by default outside production only. `PluginRegistry` runs `DETERMINISTIC` and `TOOL` steps. A plugin's write goes through `executeExternalWrite` (`effects.ts`) and must declare `effectClass`, `requiresApproval` and `destinations`. Agent tools stay read-only. Requests to other systems go through `createOutboundFetch` (`packages/harness/src/outbound.ts`), never the global `fetch`. `createApp` and `processOperationJob` have no plugins unless given a registry, so a test that uses the reference workflow passes `new PluginRegistry([researchPlugin])`.
- **Pause** lets claimed work finish: worker commit paths accept `RUN` and `PAUSE_REQUESTED` (`claimedWork` in `fence.ts`), and the run parks when the step completes. `CANCEL_REQUESTED` is always rejected.
- **Scheduling repair** (`repairScheduling`) uses one transaction per item and rechecks it under the row lock. A `READY` step counts as undelivered only if the queue says it no longer holds the job (`apps/api/src/deliveries.ts`); when the queue cannot answer, nothing is re-dispatched. Its candidate queries read steps first on purpose: joining from runs is quadratic in the backlog when statistics are stale.
- **Lease loss** aborts the work in hand (`apps/worker/src/lease.ts`): provider and tool calls take that signal, and the worker records neither a result nor a failure.
- **Approval waits** do not count towards `deadline_at`; reconciliation waits do.
- **Fault injection** exists only in `packages/evaluation/src/worker-main.ts` (used by the demo and e2e stacks); `apps/worker/src/main.ts` has no hooks and registers scripted providers only outside production.
- **Approvals** park runs in `WAITING` without holding a worker; role-gated (`research-reviewer`). Several tables (approvals, side effects) are made immutable by DB triggers in migrations 0004/0006.
- **Worker heartbeats are advisory**: `worker_heartbeats` (written by `apps/worker/src/heartbeat.ts`, read only by `GET /runtime/providers`) feeds dashboard readiness. It must never authorize, reject, claim, schedule, or otherwise alter execution; `tests/integration/runtime-providers.test.ts` enforces this.
- **Tenancy**: every tenant-owned row carries an immutable `org_id` and `environment_id`. On child rows, the `tenant_from_parent` trigger copies them from the parent; code never supplies them, and a new table needs that trigger and `tenant_immutable` (migration 0020; `tests/integration/tenancy.test.ts` fails without them). Every runtime function that takes a caller-supplied id also takes a `TenantScope` and applies `environment_id` in SQL; never check it in middleware. Such a function is wrapped in `asTenant` (`core.ts`) or opens `withTenantTransaction`, which runs it as the role `agentflow_tenant` under row-level security (migration 0022): a new tenant table also needs `ENABLE ROW LEVEL SECURITY`, the `tenant` policy and a grant (`tests/integration/row-level-security.test.ts` fails without them), and queries in one of these share a connection, so run them one after another. The worker, dispatcher and scheduler use plain `withTransaction` as the owner, which policies do not restrict. A configured credential or the console administrator acts in its `personalTenant` unless the `X-AgentFlow-Environment` header names an environment it is a member of. `workflows.owner_id` records who created the workflow and scopes nothing. `tests/integration/tenant-isolation.test.ts` enumerates the routes, fails for one it does not know, and repeats everything with the SQL tenant predicates removed. Auth is SHA-256 bearer token with constant-time compare (`apps/api/src/auth.ts`).
- **The `/v1` contract** is the table `operations` in `packages/shared/src/contract.ts` (imported as `@agentflow/shared/contract`). `serve(...)` in `app.ts` registers each operation at `/v1` and at its older path, and `apps/api/src/openapi.ts` generates the document from the same table. Add a public route there, not with `app.get`; then run `pnpm openapi`. Changes are additive only: `apps/api/src/openapi-compat.ts` allows what it knows to be additive and refuses the rest. `/v1` refuses unknown fields and query parameters, the older paths ignore them. `tests/integration/v1-contract.test.ts` calls every operation, fails for one it does not call, and fails for an answer with a field the contract leaves out. Leave a field out of the contract only on purpose, and list it there.
- **Scopes and keys**: every API route names a scope, in the contract or through `requires(...)` in `app.ts`; `tests/integration/api-keys.test.ts` lists what each route needs and fails for one it does not know. Scopes and roles are defined in `packages/shared` (`apiScopes`, `apiRoles`). An API key (`packages/runtime/src/api-keys.ts`) acts as `key:<id>` in the one environment it belongs to, its grant never changes, and nobody can issue more than they hold. The role `worker` is for keys only: people get `memberRoles`.
- **Members**: `memberships` and `invitations` belong to an organisation (`org_id`, no `environment_id`). Membership is read on every request (`membershipIn`), never cached. In someone else's organisation a person has only the scopes and reviewer roles of the membership, not their own. An account made from an invitation (`web_users.home_environment_id` set) must never get a personal organisation: in one it could start runs at the installation's expense. Only sign-up creates an account that has one, and only if the operator allows it. Any function that hands out access starts with `lockGrants`, which serialises such changes per organisation and re-reads what the actor holds; without it a removal can miss a key issued at the same moment.
- **Accounts** (`accounts.ts`; routes in `apps/api/src/account-routes.ts`): sign-up, email and the OIDC provider are each off unless configured (`accountOptions` in `packages/config`). Never match a provider identity to an account by email address. Public routes that take an address or username answer the same whether it exists or not, and do the work after answering. A link's token is stored by hash, used once and carried in the URL fragment. Changing a password, address or connected provider asks for the current password. `web_users.email` holds only confirmed addresses, and every new name goes through `assertNameFree`. The operator's account (`operatorAccountId`) takes its password only from the configuration. Tests use the stand-ins in `tests/support/`, never a real provider or mail server.
- **Audit log**: access and administration go to `audit_log` through `recordAudit`, in the transaction that makes the change; `audit_events` stays the record of what runs did. Triggers make both append-only. Never record a secret, or a username that matched nobody.

Packages:

- `shared` — canonical JSON, queue contracts, zod schemas, `defaultWorkflowDefinition`, and the `/v1` contract (`contract.ts`).
- `db` — pg pool + migration runner (tracks applied files in `agentflow_migrations` under an advisory lock; migrations are never edited after being applied — add a new numbered file).
- `harness` — `AgentHarness`, `ProviderRegistry`/`ToolRegistry`, provider adapters (Google Gemini `gemini-3.5-flash`, Groq `openai/gpt-oss-120b`, `DeterministicFakeProvider`) normalized to a common `LLMResponse`.
- `plugins` — the plugin interface, its loader and `PluginRegistry`; `examples/plugin.mjs` is the reference plugin and `tests/unit/plugins.test.ts` loads it.
- `sdk` — what customers install (ARCHITECTURE.md, Decision 15): the `/v1` client, `defineWorkflow`, and the worker for remote steps at `@agentflow/sdk/worker`. `src/generated.ts` is written by `apps/api/src/openapi-sdk.ts`; never edit it. It must keep zero dependencies and import nothing from the workspace, and its main entry must run in browsers. Plugins do not belong in it. `tests/unit/sdk-package.test.ts` installs the tarball outside the repository. Its name is a placeholder and it stays `private`.
- `research` — a plugin: the nine-step cloud-comparison reference workflow, fixed corpus, and `ScriptedResearchProvider` used by tests and evaluation.
- `evaluation` — real runner (`real-runner.ts` spawns separate API/worker/baseline OS processes, injects `SIGKILL` at named `ExecutionFaultBoundary` hooks, records an independent receiver ledger), DBOS reference runner, and the separate seeded simulator (`cli.ts`). Systems: B0/B1 (volatile baselines), A0 (AgentFlow without receiver cooperation), A1 (full), A1-nojournal / A1-cache (evaluation-only ablations), DBOS, C1 (Temporal-style) and C2 (LangGraph-style) in-repo baselines. Scenarios E0–E8, E2B and R1 are defined in README §8. `token-report.ts` (`pnpm eval:token-report <dir>`) writes `token-report.md`. Live campaigns (`--provider gemini|groq`) require `--max-campaign-tokens`; use `--dry-run` first.
- `telemetry` — OpenTelemetry setup (imported via each app's `instrumentation.ts`).
- `ui` — the shared design system for `apps/web` and `apps/site`: Tailwind CSS v4 theme (`src/styles/theme.css`, shadcn token names, monochrome; `dark:` follows `html[data-theme="dark"]`, and the dark tokens also apply under `prefers-color-scheme: dark` when no attribute is set), shadcn/ui components in `src/components/ui/` (imports rewritten to relative `.js` paths so NodeNext typechecks them; `radix-ui` is pinned to 1.8.1 because 1.8.2 depends on an unpublished `@radix-ui/rect`), shared primitives `StatusChip`, `Tag`, `SectionLabel`, `ListRow`, `ProvenancePanel`, and the brand `AgentFlowMark` / `Wordmark`. Type: only the tokens `--font-display` (Newsreader, headlines and card titles), `--font-sans` (DM Sans, everything else) and `--font-mono` (Geist Mono, data); never a family name in a component. The scale lives in `type-*` utilities, named so `tailwind-merge` does not drop them. Each app's `src/index.css` imports `@agentflow/ui/theme.css` and is bundled by `@tailwindcss/vite`.

`apps/cli` is the `agentflow` terminal client: Commander commands over a typed `ApiClient` (the only HTTP code), testable via `run(argv, io)`. It must only import `@agentflow/shared` and `@agentflow/sdk` from the workspace, which `build.mjs` bundles (ARCHITECTURE.md, Decision 16), and never touches Postgres. Contract routes go through the SDK (`ApiClient.call`), the few others through `request`. Secrets go through `CliIO.secrets`; never write one to the config file unless `--insecure-storage` was given. `dev` and `deploy` load the project's code in a child process (`project-process.ts`) that uses the project's copy of the SDK. `tests/integration/cli-project.test.ts` runs the packed CLI outside the repository. `apps/web` is a React 19 + Vite operations dashboard talking to the API through the `/api` proxy (`src/api.ts`): through the SDK client for everything in the `/v1` contract, and directly for the routes outside it, which the file lists. Its `src/design/*` wrappers (Button, Card, StatusPill, Dialog, Tabs, …) keep their old APIs but render `@agentflow/ui`; routes other than Runs and Login are lazy-loaded (the Usage chart pulls in Recharts). The e2e tests select on marker classes kept beside the utilities (`.run-title .pill[title]`, `.metric`, `.metric-value`, `.wf-step`, `.nav-item`, `.nav-count`) — keep them.

`apps/site` is the public project site (React 19 + Vite, static). Every evaluation figure it shows is read at build time by a Vite plugin (`apps/site/evidence/load.ts` → `virtual:evidence`, typed via `src/data.ts`) from the campaigns cited in README §15; pages render values from `evidence/derive.ts`, never hand-typed numbers. When README §15 gains or drops a cited campaign, update `MEASURED_CAMPAIGNS` / `SIMULATED_CAMPAIGNS` in `load.ts` and `tests/unit/site-evidence.test.ts` together. Its visual system (shared with `apps/web`) is in `apps/site/DESIGN.md`; the direction contract lives in `apps/site/.impeccable/surfaces/`. Evidence is framed with `ProvenancePanel` (measured: solid border; modelled: dashed + "Model output"). The hero's three.js backdrop (`HeroBackdrop.tsx`) is a lazy chunk mounted only after idle, with WebGL, and never under reduced motion; the static CSS gradient is the fallback.

## Repo notes

- Production programme documents: `STATUS.md` (current milestone, start here), `ROADMAP.md`, `AUDIT.md` (findings with evidence), `ARCHITECTURE.md` (current and target design, decisions), `THREAT_MODEL.md`, `SECURITY.md` and `AGENTS.md` (working rules for any coding agent). Target sections describe planned work, not existing behaviour. Update `STATUS.md` in the change that completes an item.
- The other top-level `*.md` files (`AgentFlow-Research-and-Architecture.md`, `prototype_concept.md`, etc.) are early design notes; the Python prototype they describe was never implemented. Treat README + code as authoritative for current behaviour.
- Only the campaign directories cited in README §15 and the `load-m1-*` and `load-m2-*` measurements cited in ARCHITECTURE.md section 8 are tracked under `evaluation-results/`; other runs are gitignored scratch.
