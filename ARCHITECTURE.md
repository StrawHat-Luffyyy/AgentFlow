# AgentFlow architecture

Sections 1 to 3 describe the code as it is at `c7f3b85`. Sections 4 to 9 describe the target. Nothing in the target sections exists yet unless it says so. Delivery order is in [ROADMAP.md](ROADMAP.md).

## 1. System today

```
 console (React)   CLI
        \          /
         v        v
   +------------------------------+
   | API process                  |      +------------+
   |  routes, auth                |----->| PostgreSQL |  source of truth:
   |  outbox dispatcher           |      |            |  runs, steps, attempts, checkpoints,
   |  recovery scheduler          |      |            |  approvals, effects, usage, outbox
   |  migrations, PDF rendering   |      +------------+
   +------------------------------+            ^
        | operation reference                  | fenced claim, renew, commit
        v                                      |
      Redis / BullMQ ------------------> worker process ----> model provider
```

| Package | Role |
|---|---|
| `packages/runtime` | Every state transition, as transactional functions over PostgreSQL |
| `packages/shared` | Schemas, queue contract, canonical JSON |
| `packages/harness` | Provider and tool registries, provider adapters |
| `packages/plugins` | The interface for code the operator installs, and what runs `DETERMINISTIC` and `TOOL` steps |
| `packages/db` | Connection pool and migration runner |
| `packages/research` | Reference workflow, fixed corpus, scripted providers. A plugin |
| `packages/evaluation` | Fault injection, campaigns, simulator |
| `apps/api`, `apps/worker` | Thin processes around `runtime` |
| `apps/web`, `apps/cli`, `apps/site`, `apps/demo` | Console, terminal client, public site, presenter demo |

## 2. Execution model

1. `createRun` writes the run, its first step, a checkpoint and an outbox row in one transaction.
2. The dispatcher publishes a reference to BullMQ. The job contains ids and a generation, never authority.
3. A worker claims the step in PostgreSQL. The claim takes a time-limited lease and increments the step's epoch.
4. The worker executes, renewing the lease on a heartbeat. Each model response is journalled in its own transaction.
5. Completion commits the result, attempt, checkpoint, next step and next outbox row together, only if the epoch still matches.
6. A remote step follows the same path, except that a customer's worker claims it over HTTPS and no queue is involved (Decision 3).
7. The scheduler repairs what crashes leave behind: expired leases, due retries, deadlines and lost deliveries. Each repair is its own transaction. A delivery counts as lost only when the queue says it no longer holds the job.

## 3. Invariants

These hold today and every change must keep them.

1. A queue message never authorises execution.
2. Every commit from a worker checks lease owner, epoch and expiry.
3. An external write is either idempotent at the receiver, or its ambiguous outcome is `UNKNOWN` and waits for a decision.
4. Workflow versions are immutable, and a run stays on the version it started with.
5. State recovers from PostgreSQL alone.
6. Heartbeat and readiness data never affects execution.
7. Applied migrations are never edited.

Two more were added in M0:

8. Every tenant-owned read or write carries the tenant in its SQL predicate (S-01).
9. A pause never discards a completed, billed response (R-01). Cancelling discards the output but keeps the usage record.

## 4. Target system

The same codebase and the same core, deployed as separately scalable roles, with customer code outside the trust boundary.

```
 console   CLI   SDK   MCP clients
    |       |     |        |
    |       |     |     apps/mcp   (stdio or Streamable HTTP; an ordinary API client)
    v       v     v        v
 +--------------------------------------------+
 | role: api        /v1 REST, auth, limits     |
 +--------------------------------------------+
 | role: scheduler  dispatch, repair, retention|----> PostgreSQL, Redis
 +--------------------------------------------+
 | role: worker     model calls, built-in tools|----> model providers
 +--------------------------------------------+
 | role: egress     webhooks (isolated network)|----> customer endpoints
 +--------------------------------------------+
       ^
       | claim, heartbeat, complete over HTTPS
 customer worker (AgentFlow SDK, in the customer's infrastructure)
```

`role` is a start-up option on one image, not a separate service codebase. A small self-hosted installation can run every role in one process.

## 5. Decisions

Each entry records the choice, the reason, and what would change it.

### Decision 1: Keep the runtime, PostgreSQL and BullMQ

**Choice.** Evolve the existing modular monolith.
**Reason.** The core is correct under the tested crash and race conditions. The bottlenecks found (P-01, P-02, R-04) are implementation details. A rewrite would discard tested behaviour for no measured gain.
**Revisit if.** Load tests in M1 show the M1 targets cannot be met. Because PostgreSQL already holds every ready step, replacing BullMQ with direct `SKIP LOCKED` claiming is the simplest alternative and would remove a dependency. M1 measured no need for it: the missed target is about order between tenants (section 8), not queue speed.

### Decision 2: Organisation, project, environment

**Choice.** Three levels. An organisation has members and billing. A project groups workflows. An environment (for example development and production) isolates runs, keys and limits. Every tenant-owned table carries `org_id` and `environment_id`.
**Reason.** A separate workspace level between organisation and project was considered. It adds permission rules without a distinct need, so a project fills that role. The columns are repeated on child tables so that access checks and indexes do not need joins.
**Enforcement.** Data-access functions require a `TenantContext`. PostgreSQL row-level security is the second layer: each request's transaction takes a role that cannot bypass it and names its tenant, both with `SET LOCAL`. The worker, dispatcher and scheduler work across tenants as the role that owns the tables. One login serves both, so self-hosting needs no second connection string. The cost of that choice: this layer catches a missing tenant predicate, not an attacker who can run SQL of their own, who could reset the role.
**Migration.** Additive. Each existing `owner_id` becomes a personal organisation with one project and one environment. `owner_id` stays until a later release.
**Status.** The three levels, the columns, the backfill and `TenantScope` (the name used in code) exist since migration 0020. A trigger copies the columns from the parent row, so no insert can name another tenant and a process of the previous version writes correct rows during an upgrade. Row-level security exists since migration 0022, members and invitations since 0023. Organisations cannot be created or renamed yet, and each has one project and one environment: people are invited into an existing personal organisation, whose principal is its owner. A request names another environment in the `X-AgentFlow-Environment` header. An account made from an invitation has no personal organisation, because in one it could start runs that the installation pays for.

### Decision 3: Customer code runs in customer workers

**Choice.** A developer writes step handlers with the SDK and runs them in their own process. That process claims work from AgentFlow over HTTPS using the same lease and epoch protocol internal workers use.
**Reason.** This removes the closed handler set (D-01) without executing untrusted code in the platform. Customer secrets stay with the customer. The existing fencing design already fits an untrusted, unreliable worker.
**Cost.** Developers must run a process. For quick starts, `agentflow dev` runs one locally.
**Status.** The protocol exists since migration 0027 and the SDK's worker speaks it (Decision 15). `agentflow dev` runs one locally (Decision 16). A step of kind `REMOTE` names a handler and an effect class. A worker holds an API key with the scope `steps:execute` and uses four `/v1` operations: claim, heartbeat, complete and fail. `packages/runtime/src/remote.ts` runs them through the same claim, fence and commit functions as our own workers, under row-level security.
**No queue.** Remote steps have no outbox row and never reach BullMQ. A worker asks for the handlers it has, and PostgreSQL gives it the oldest ready step with `SKIP LOCKED`. Workers poll, about once a second when idle; holding the request open until there is work can be added later.
**Identity of a claim.** The attempt's id stands for one step under one epoch. Only the principal that claimed an attempt may settle it, so a second key in the same environment cannot.
**Writes.** AgentFlow does not see when a worker sends a write, so for the two write classes it records one as in flight in the claim itself. Losing such a worker during an `UNSAFE_WRITE` therefore always leaves the outcome `UNKNOWN`, even if nothing was sent. So does a reported failure, unless the worker says that nothing was sent.
**Left out.** No tables for worker tokens or registered handlers: API keys do the first, and each claim names its handlers. So nothing warns of a step that no worker can run; it waits until the run's deadline.
**Revisit if.** Customers ask for hosted execution. That is a separate product with its own isolation design, such as microVMs, and must not be approximated with an in-process sandbox.

### Decision 4: Workflows stay declarative

**Choice.** A workflow remains versioned data, now with customer-defined step names. Parallel branches and conditions are added later as graph edges.
**Reason.** Declarative workflows can be displayed, validated, compared and approved. Replaying arbitrary code would require deterministic customer code, which is the main source of difficulty in that style of engine.
**Cost.** Dynamic control flow is less natural than in code-first tools. Bounded agent steps cover much of that need.

### Decision 5: One contract, several clients

**Choice.** The zod schemas generate the OpenAPI document. The TypeScript SDK, CLI, console and MCP server all use the public `/v1` API and nothing private.
**Reason.** One source prevents drift and means every client exercises the same authorisation.
**Compatibility.** Current unversioned routes remain as aliases for one minor release after `/v1` ships. Within `/v1`, changes are additive only.
**Status.** `/v1` and its OpenAPI document exist. One table (`packages/shared/src/contract.ts`) defines both the routes and the document, and CI compares the document with the one before the change. The comparison allows only changes it knows to be additive, so it can refuse a harmless one but should not miss a harmful one. The console and the CLI use `/v1` through the SDK.
**Strict requests.** `/v1` refuses unknown fields and query parameters. Accepting them later is additive, refusing them later would not be. The cost: a newer client that sends a new field to an older installation gets an error, not silence.
**Left out.** Routes of the reference workflow and of the installation (`/reference-corpora`, `/reference-workflows`, `/runs/:id/sources`, `/runs/:id/report.pdf`, `/runtime/providers`) and those for browser accounts are not in `/v1`, because adding one later is possible and removing one is not. Three answers also hold internals the document does not promise: a checkpoint's `snapshot`, `continuationState` of a harness operation, and `raw` of a usage record.

### Decision 6: MCP is a client of the API

**Choice.** `apps/mcp` depends on the SDK and has no database access.
**Reason.** An integration should not be able to bypass authorisation or couple the engine to a protocol that is still changing. The current revision, 2026-07-28, removed the initialise handshake and protocol sessions and moved long-running tasks to an extension.

| Topic | Design |
|---|---|
| Protocol | Serve 2026-07-28 and also 2025-11-25, since client support for the newer revision could not be confirmed for every named product. Test both |
| Transports | stdio for local use, Streamable HTTP at `/mcp` for remote. No deprecated HTTP+SSE |
| Long runs | `run_workflow` returns a run id at once; `get_run` reports status. The Tasks extension is added only when target clients support it |
| Tools | `list_workflows`, `get_workflow`, `run_workflow`, `list_runs`, `get_run`, `get_run_logs`, `cancel_run`, `retry_run` |
| Opt-in tools | Pause, resume, version publishing, approval. Off by default |
| Local auth | API key from the environment |
| Remote auth | OAuth 2.1 resource server: protected resource metadata, audience and issuer validation, scope challenges, no token forwarding. API keys are accepted for clients that can send a header |
| Transport safety | Validate `Origin`, check that `Mcp-Method` and `Mcp-Name` headers match the body, apply API rate limits |

### Decision 7: Use an existing authorisation server

**Choice.** AgentFlow validates tokens and does not issue OAuth tokens itself. Self-hosted installations configure any standards-compliant OIDC provider or use API keys only.
**Reason.** Building an authorisation server is high-risk work that does not differentiate the product.
**Status.** Sign-in through one provider per installation exists since migration 0026: authorization code flow with PKCE, state and nonce, through `openid-client`. An account is found by the provider's permanent subject and never by email address, because an address can change hands. Checking a provider's access tokens on API requests is later work, with MCP.
**Open.** The provider for a hosted service may cost money and needs the owner's approval.

### Decision 8: API keys

**Choice.** Format `af_<env>_<id>_<secret>`. The database stores the id and a SHA-256 of the secret. Keys belong to one environment and carry scopes, an optional expiry and a last-used time. Rotation permits two active keys.
**Reason.** The secret is long and random, so a fast hash is appropriate. The prefix allows secret scanning. `AGENTFLOW_AUTH_CREDENTIALS` remains as a bootstrap method for self-hosting.
**Status.** Keys exist since migration 0021. The roles below exist as named sets of scopes for keys and members. Owner is not one that can be given: it is the principal of the personal organisation. Webhooks have a scope of their own, `webhooks:manage`, since migration 0028; keys issued before that do not hold it. Billing and organisation deletion do not exist yet. Reviewer reads every run in its environment, not only those awaiting review, and also needs the reviewer role that the approval step names.

| Role | Permissions |
|---|---|
| Viewer | Read runs, workflows and usage |
| Developer | Viewer, plus publish workflows and start or control runs |
| Operator | Developer, plus reconcile unknown effects |
| Reviewer | Read runs awaiting review and decide approvals |
| Admin | All of the above, plus members, keys, webhooks and limits |
| Worker | Claim and settle remote steps, and nothing else. For keys only, not for members |
| Owner | Admin, plus billing and organisation deletion |

### Decision 9: Webhooks use the outbox pattern

**Choice.** Lifecycle events commit in the same transaction as the state change. The egress role delivers them at least once with backoff, a dead-letter state and manual redelivery. Signatures cover the event id, timestamp and body.
**Reason.** This reuses a pattern the project already implements well. Outbound rules are in [THREAT_MODEL.md](THREAT_MODEL.md) section 6.
**Status.** Exists since migration 0028. Triggers on `workflow_runs` and `approvals` write one delivery per endpoint, so no code path can change a run without it. `packages/runtime/src/webhooks.ts` holds the endpoints and the claims, and `apps/api/src/webhooks.ts` sends. For now it runs in the API process; the egress role on a network of its own comes in M5.
**Payload.** Ids and states only. A leaked address or secret then gives away no customer data, and the triggers read nothing else.
**Signature.** The format of Standard Webhooks, so receivers in any language have a library. The time signed is that of the attempt, because a retry may come a day after the event.
**Secrets.** Derived with HMAC from the operator's `AGENTFLOW_WEBHOOK_KEY`, the endpoint and a number that rotation raises. Nothing to sign with is stored, so a copy of the database cannot forge a delivery. The cost: a new operator key invalidates every secret. A stored hash of each secret detects that, and the sender then sends nothing. Tenants' provider keys (M6) cannot be derived and will need encryption.
**Fairness.** A sender takes at most five deliveries of an environment at a time, and no more until those are settled, so a slow receiver delays only its own environment.
**Left out.** Ordered delivery. Turning off an endpoint that keeps failing. Deleting old deliveries, which comes with retention (M5). Private addresses for self-hosted installations. An event stream. Console screens (M6).

### Decision 10: Fair scheduling

**Choice.** Enforce per-environment concurrency when a step is claimed, in PostgreSQL. Dispatch takes ready steps round-robin across environments.
**Reason.** Limits checked only at the queue would break invariant 1.
**Status.** Exists since migration 0024. The queue is first in, first out, so the dispatcher keeps it only as long as the workers can empty it between two passes, and the rest waits in the outbox. Each free place goes to the environment with the least work running or queued, and a delivery goes to the front of the queue if its turn comes before that of the one there. `claimOperation` counts an environment's running steps under a lock before it commits; a refused step gets a new delivery. Steps on customers' own workers count towards the limit but not in the turns, because they take no worker slot of ours. Limits are columns of `environments`, where NULL means the installation's default, and only the operator can set them (`pnpm limits`). Fairness is between environments, not between the members or workflows of one.

### Decision 11: Licence

**Choice.** Apache-2.0, except for the files listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). It is familiar to companies, includes a patent grant and is compatible with every production dependency found in the audit.
**Alternatives.** MIT is simpler but has no express patent grant. A source-available licence protects against hosted competitors and slows adoption. AGPL causes many companies to refuse a dependency.
**Context.** GitHub reports MIT for Temporal, DBOS Transact (TypeScript) and Hatchet, and Apache-2.0 for Trigger.dev. Inngest and Restate use licences GitHub does not classify.
**Decided** by the owner on 2026-12-29. Code already published under Apache-2.0 cannot be withdrawn from it later.

### Decision 12: Separation of duties for approvals

**Choice.** An environment can require that whoever started a run does not decide its approvals. The rule covers approving and rejecting; the starter can still cancel. It is off by default, and only the operator can set it (`pnpm limits <environment id> --separate-approvers on`).
**Reason.** On by default, it would leave a person working alone unable to finish a run with an approval. There is no API route for it, because an administrator it restricts could switch it off.
**Alternative.** A policy on each approval step. Rejected: a developer could publish a version without it.
**API keys.** A key stands for whoever issued it and whoever held the key it replaced, back to the first. If the starter and the decider have anyone in common, the decision is refused.
**Limit.** It compares accounts and keys, not people. Someone with a second account, or a key another person gave them, can still approve their own run.
**Status.** Exists since migration 0025. `workflow_runs.started_by` records the starter and cannot change. Runs from before it have no known starter, so nobody can decide their approvals while the rule is on. `decideApproval` checks the rule in the transaction that records the decision, and a refusal goes to the audit log.

### Decision 13: Accounts and email

**Choice.** Sign-up, email and sign-in through a provider are separate switches, all off by default. Email is sent over SMTP. Someone signing up gives only an address, and chooses the password from the link sent to it.
**Reason.** If the password were chosen first, a stranger could prepare an account under someone else's address and wait for its owner to confirm it. SMTP works with any provider, so it does not decide the one for a hosted service.
**Spending.** An account made by sign-up owns an organisation, and its runs use the operator's provider keys. Sign-up therefore refuses to start without a daily token limit. That limit is per environment; nothing caps all accounts together.
**Without email.** The operator prints a reset link with `pnpm reset-password`.
**Delivery.** Emails are sent after the request is answered, so that its timing does not tell whether an account exists. One that fails is logged and not retried; the person asks again.
**Status.** Exists since migration 0026. Limits on emails and password checks count per API process.

### Decision 14: Plugins are the operator's code

**Choice.** Providers, agent tools, step handlers and external writes can be added as plugins: modules named in `AGENTFLOW_PLUGINS` and loaded into the API and the workers at start-up. Tenants cannot add any. Their code runs on their workers (Decision 3).
**Reason.** The reference workflow was compiled into both processes (M-03), and every tool for an agent step needed a change to the core. Loading tenants' code into our process would need isolation we do not have, and an in-process sandbox is not that.
**Writes.** A plugin's write goes through the same journal, fence and reconciliation as a built-in one (`executeExternalWrite` in `effects.ts`). It must declare its effect class, whether it needs an approval of the exact payload, and its destinations. A write that does not is refused at start-up.
**Prompt injection (S-16).** The limits are enforced by code and do not depend on what a model was told: tools can only read, a step names the tools it allows, requests go only to declared hosts under the rules of THREAT_MODEL.md section 6, and results are limited in size.
**Checked twice.** The API refuses a workflow version that names something not installed or contradicts its contract. The worker checks a write's effect class and version again, because the plugin may have changed since.
**Production.** Nothing is loaded by default, and scripted providers are never registered.
**Left out.** The schema in `packages/shared` still lists the reference handlers, because `/v1` may not drop accepted values and `stepOutputKeys` knows what they return. `publish-approved-report` stays built in, since the evaluation systems share it. Which plugins a process has is not recorded anywhere, so nothing warns when the API and a worker differ.
**Revisit if.** Tenants ask for tools of their own that a model can call. These would be calls to the tenant's worker, not plugins.

### Decision 15: The SDK is generated and compiled, the rest is not

**Choice.** `packages/sdk` is the one package that is compiled for others. Its types and client methods are generated from the OpenAPI document into `src/generated.ts`, which is committed. It has no dependencies.
**Reason.** A client written by hand would drift from the contract. Types inferred from the zod schemas would bring zod and `packages/shared`, which is private, into every project that uses the SDK. The document already holds all that a client needs, and CI already guards it.
**Generator.** Ours, about 150 lines (`apps/api/src/openapi-sdk.ts`), run by `pnpm openapi`. The document uses few schema keywords. The generator stops at one it does not know, so a new one cannot turn into a wrong type unnoticed. `openapi:check` and a unit test fail when the file is out of date. A value marked `x-extensible-enum` becomes a type that lists the known values and accepts others.
**Build.** Inside the workspace the package is used as source, like every other: its `exports` point at `src`. `publishConfig.exports` points at `dist`, and pnpm swaps the two when it packs. So `pnpm sdk:pack` builds and packs, no other package needs a build first, and nothing runs against old output. `npm pack` would not make that swap; use pnpm. The build is an explicit step and not a `prepack` hook, because pnpm skips hooks where `ignore-scripts` is set and would then pack a package without code.
**Proof.** `tests/unit/sdk-package.test.ts` installs the tarball with npm, offline, in a new project outside the repository, runs it in plain Node and compiles against its declarations. `tests/integration/sdk-worker.test.ts` kills a worker of that project in the middle of a step.
**Two entry points.** `@agentflow/sdk` runs in browsers too, since the console uses it. `@agentflow/sdk/worker` needs Node.
**Workflows.** `defineWorkflow` produces the declarative definition of Decision 4 and keeps the handlers beside it. It sends no code to AgentFlow.
**Worker.** It behaves as `examples/remote-worker.mjs`, the reference for the protocol. One addition: output that AgentFlow refuses to store fails the step for good, as `INVALID_OUTPUT`, instead of letting the lease run out and running the step again.
**Left out.** Retries in the client, because only the caller knows which requests may be repeated. Checking a handler's input at run time.
**Open.** The npm organisation and the package's name are the owner's decision. Until then the package is `private`, so it cannot be published by accident.

### Decision 16: The CLI is bundled, and runs a project's code with the project's own SDK

**Choice.** `pnpm cli:pack` bundles `apps/cli` with esbuild into one file. The workspace packages it uses go into the bundle; `commander`, `zod` and `@napi-rs/keyring` stay ordinary dependencies.
**Reason.** `packages/shared` is private, so npm could not install it. Public packages keep their own licence files and updates when npm installs them. `packages/shared` declares no side effects and has its telemetry in a file of its own, so OpenTelemetry stays out of the bundle.
**Project code.** `dev` and `deploy` load `agentflow.ts` in a process of its own, which Node 24 runs without a compile step. There, `dev` uses the SDK that the project has installed. With a second copy from the CLI, a `StepError` thrown by a handler would not be recognised, and a step that must not be repeated would be. The process stops when its parent disappears.
**Version numbers.** The API chooses them. `version` is optional in `POST /v1/workflows/{id}/versions`; without it, the answer is the version that has this definition, or a new one with the next number, decided under a lock. A client could not compare reliably: the API fills in defaults, does not list `cacheScope`, and two deployments could take the same number.
**Names.** Workflow names are not unique in an environment. `deploy` uses the oldest workflow of a name, so two first deployments at once agree afterwards.
**Credentials (S-19).** They go to the operating system's credential store, through `@napi-rs/keyring`: prebuilt binaries, no install script. The CLI never falls back to the config file by itself, because nobody would notice. `dev` gives the project's process a key that can only run steps, not the login.
**Left out.** Uploading code, which would be hosted execution (Decision 3). Collecting what handlers print: `logs` shows the run's events. Starting the API and its databases from `dev`: that remains Compose. Commands for keys and members.
**Not published.** `agentflow init` does not write the SDK into `package.json`, because whoever owns that name on npm could then run code on the developer's machine. It says to install the tarball. Change this when the name is decided.

## 6. Data model additions

| Table | Purpose |
|---|---|
| `organizations`, `projects`, `environments` | Tenancy |
| `memberships`, `invitations` | People and roles (exist since 0023) |
| `users` | `web_users` migrates in |
| `api_keys` | Decision 8 |
| `audit_log` | Append-only record of access and administration, separate from run events |
| `usage_daily` | Totals derived from `usage_records`. Limits are columns of `environments` (since 0024) |
| `webhook_endpoints`, `webhook_deliveries` | Decision 9 (exist since 0028) |

`usage_records` remains the only source for billing. Aggregates can always be rebuilt from it.

## 7. Code structure

`packages/runtime/src/index.ts` lists the package's exports. The code is split by concern: `runs`, `claims`, `completion`, `failure`, `control`, `approvals`, `effects`, `remote`, `harness-ops`, `repair`, `usage` and `webhooks`. One shared fence (`fence.ts`: `lockClaim`, `assertFence`) replaced the repeated predicates, with the allowed control states as an explicit argument. That prevents a repeat of R-01.

The reference workflow and scripted providers are a plugin, which production does not load by default (Decision 14).

## 8. Service targets

The targets are goals for a reference setup: one API, one scheduler and two workers on 4 vCPU and 8 GB, with a separate PostgreSQL of the same size. That setup has not been measured. The results below are from `pnpm eval:load` on 2026-12-29 on one laptop (12 logical CPUs, 16 GB, Windows) that ran everything, PostgreSQL and Redis in Docker included. The code was commit `e38f231` plus the then uncommitted M1 changes.

| Measure | Target | On the host | In containers | Result |
|---|---|---|---|---|
| Accepted run lost after any single process crash | 0 in 10,000 injected crashes | 0 of 5,991 runs, 10,005 crashes; 17 failed (see below) | not run | None lost; missed by the harness's stricter rule |
| Duplicate commit for one step | 0 in the same campaign | 0 | not run | Met |
| `GET /v1/runs` p95 with 1 million runs in the tenant | under 150 ms | 20.9 ms | 27 ms | Met |
| `POST /v1/runs` p95 | under 100 ms | 56.8 ms at 50 requests/s | 49.2 ms | Met |
| Ready step to worker claim, p95, workers idle | under 500 ms | 134 ms | 113 ms | Met |
| Sustained steps with no-op handlers | 200 per second | 449 over 60 s; slowest 10 s 373 | 462; slowest 10 s 443 | Met |
| Recovery after a worker is killed | within lease duration plus 5 s | 18.2 s at worst, 15 s lease | not run | Met |
| Work delayed in one tenant by another tenant's 10,000-run backlog | p95 claim delay under 2 s | 19.6 s | 23.1 s | **Missed**; met since M2, see below |

Raw results: [host](evaluation-results/load-m1-host/report.md), [containers](evaluation-results/load-m1-containers/report.md), [crashes](evaluation-results/load-m1-crashes/report.md). The routes were measured without the `/v1` prefix, which did not exist yet.

- **The 17 failed runs.** The harness's rule is that every accepted run must succeed. These ended as `FAILED` with `LEASE_EXPIRED`, which the runtime reports for a step that has used all its attempts, 20 here. The campaign crashes workers so often that a later run of 705 crashes lost 69% of the publish step's attempts, and the one run that failed there had used all 20.
- **The backlog.** The queue was first in, first out across tenants. Decision 10 fixed that; see the M2 results below.
- **Variation.** Shorter trials earlier the same day measured 155 steps per second on the host. The cause was not found, so treat throughput on this machine as indicative.
- **Containers** used Node 22, the image at hand. AgentFlow supports Node 24 and later.
- **Outages.** Flushing Redis, restarting Redis, restarting PostgreSQL, and cutting one worker off from both for 8 s each lost no accepted run and committed nothing twice.

**M2 results** ([host](evaluation-results/load-m2-host/report.md)), measured on 2026-12-30 on the same laptop while it was also busy with other work, after fair dispatch (Decision 10) was added:

- **Backlog of another tenant.** p95 claim delay 0.5 s behind 10,000 runs of no-op steps, and 0.9 s when each of those steps takes 1 s, which is the time until a worker slot becomes free. Met.
- **Throughput.** 178 steps per second, slowest 10 s 153. Missed in this campaign. The previous commit was as slow on the machine in that state. To separate the two, both versions ran at the same moment, four rounds of 30 s: the previous commit did 86, 88, 127 and 103 steps per second and this one 84, 84, 114 and 100, so fair dispatch costs about 5% with no-op steps. The target needs measuring again on a quiet machine.
- **Faults.** The outage and partition scenarios lost nothing and committed nothing twice, and neither did 205 worker and API crashes. That is far fewer crashes than the 10,000 the target names, so the M1 campaign remains the evidence for it.

A production availability objective is set only after the system has run under observation.

## 9. Deployment

- **Local:** Compose bound to localhost. `agentflow dev` runs a project's steps against it.
- **Self-hosted:** a production Compose file first. A Helm chart only if users ask for one.
- **Hosted:** any container platform with managed PostgreSQL and Redis. No provider is selected; this needs approval because it costs money.
- **Migrations:** a one-off job with schema rights runs before the new version starts. Application roles lose those rights. Schema changes expand first and remove old structures in a later release.
- **Backups:** PostgreSQL point-in-time recovery. Redis needs none, because it is rebuilt from PostgreSQL.
