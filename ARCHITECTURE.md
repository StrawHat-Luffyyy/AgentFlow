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
| `packages/db` | Connection pool and migration runner |
| `packages/research` | Reference workflow, fixed corpus, scripted providers |
| `packages/evaluation` | Fault injection, campaigns, simulator |
| `apps/api`, `apps/worker` | Thin processes around `runtime` |
| `apps/web`, `apps/cli`, `apps/site`, `apps/demo` | Console, terminal client, public site, presenter demo |

## 2. Execution model

1. `createRun` writes the run, its first step, a checkpoint and an outbox row in one transaction.
2. The dispatcher publishes a reference to BullMQ. The job contains ids and a generation, never authority.
3. A worker claims the step in PostgreSQL. The claim takes a time-limited lease and increments the step's epoch.
4. The worker executes, renewing the lease on a heartbeat. Each model response is journalled in its own transaction.
5. Completion commits the result, attempt, checkpoint, next step and next outbox row together, only if the epoch still matches.
6. The scheduler repairs what crashes leave behind: expired leases, due retries, deadlines and lost deliveries.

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
**Revisit if.** Load tests in M1 show the M1 targets cannot be met. Because PostgreSQL already holds every ready step, replacing BullMQ with direct `SKIP LOCKED` claiming is the simplest alternative and would remove a dependency.

### Decision 2: Organisation, project, environment

**Choice.** Three levels. An organisation has members and billing. A project groups workflows. An environment (for example development and production) isolates runs, keys and limits. Every tenant-owned table carries `org_id` and `environment_id`.
**Reason.** A separate workspace level between organisation and project was considered. It adds permission rules without a distinct need, so a project fills that role. The columns are repeated on child tables so that access checks and indexes do not need joins.
**Enforcement.** Data-access functions require a `TenantContext`. PostgreSQL row-level security is the second layer: the application connects as a role that cannot bypass it and sets the tenant with `SET LOCAL` in each transaction. The scheduler uses a separate role for cross-tenant work.
**Migration.** Additive. Each existing `owner_id` becomes a personal organisation with one project and one environment. `owner_id` stays until a later release.

### Decision 3: Customer code runs in customer workers

**Choice.** A developer writes step handlers with the SDK and runs them in their own process. That process claims work from AgentFlow over HTTPS using the same lease and epoch protocol internal workers use.
**Reason.** This removes the closed handler set (D-01) without executing untrusted code in the platform. Customer secrets stay with the customer. The existing fencing design already fits an untrusted, unreliable worker.
**Cost.** Developers must run a process. For quick starts, `agentflow dev` runs one locally.
**Revisit if.** Customers ask for hosted execution. That is a separate product with its own isolation design, such as microVMs, and must not be approximated with an in-process sandbox.

### Decision 4: Workflows stay declarative

**Choice.** A workflow remains versioned data, now with customer-defined step names. Parallel branches and conditions are added later as graph edges.
**Reason.** Declarative workflows can be displayed, validated, compared and approved. Replaying arbitrary code would require deterministic customer code, which is the main source of difficulty in that style of engine.
**Cost.** Dynamic control flow is less natural than in code-first tools. Bounded agent steps cover much of that need.

### Decision 5: One contract, several clients

**Choice.** The zod schemas generate the OpenAPI document. The TypeScript SDK, CLI, console and MCP server all use the public `/v1` API and nothing private.
**Reason.** One source prevents drift and means every client exercises the same authorisation.
**Compatibility.** Current unversioned routes remain as aliases for one minor release after `/v1` ships. Within `/v1`, changes are additive only.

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
**Open.** The provider for a hosted service may cost money and needs the owner's approval.

### Decision 8: API keys

**Choice.** Format `af_<env>_<id>_<secret>`. The database stores the id and a SHA-256 of the secret. Keys belong to one environment and carry scopes, an optional expiry and a last-used time. Rotation permits two active keys.
**Reason.** The secret is long and random, so a fast hash is appropriate. The prefix allows secret scanning. `AGENTFLOW_AUTH_CREDENTIALS` remains as a bootstrap method for self-hosting.

| Role | Permissions |
|---|---|
| Viewer | Read runs, workflows and usage |
| Developer | Viewer, plus publish workflows and start or control runs |
| Operator | Developer, plus reconcile unknown effects |
| Reviewer | Read runs awaiting review and decide approvals |
| Admin | All of the above, plus members, keys, webhooks and limits |
| Owner | Admin, plus billing and organisation deletion |

### Decision 9: Webhooks use the outbox pattern

**Choice.** Lifecycle events commit in the same transaction as the state change. The egress role delivers them at least once with backoff, a dead-letter state and manual redelivery. Signatures cover the event id, timestamp and body.
**Reason.** This reuses a pattern the project already implements well. Outbound rules are in [THREAT_MODEL.md](THREAT_MODEL.md) section 6.

### Decision 10: Fair scheduling

**Choice.** Enforce per-environment concurrency when a step is claimed, in PostgreSQL. Dispatch takes ready steps round-robin across environments.
**Reason.** Limits checked only at the queue would break invariant 1.

### Decision 11: Licence

**Choice.** Apache-2.0, except for the files listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). It is familiar to companies, includes a patent grant and is compatible with every production dependency found in the audit.
**Alternatives.** MIT is simpler but has no express patent grant. A source-available licence protects against hosted competitors and slows adoption. AGPL causes many companies to refuse a dependency.
**Context.** GitHub reports MIT for Temporal, DBOS Transact (TypeScript) and Hatchet, and Apache-2.0 for Trigger.dev. Inngest and Restate use licences GitHub does not classify.
**Decided** by the owner on 2026-12-29. Code already published under Apache-2.0 cannot be withdrawn from it later.

## 6. Data model additions

| Table | Purpose |
|---|---|
| `organizations`, `projects`, `environments` | Tenancy |
| `users`, `memberships`, `invitations` | People and roles; `web_users` migrates in |
| `api_keys` | Decision 8 |
| `audit_log` | Append-only record of access and administration, separate from run events |
| `quotas`, `usage_daily` | Limits, and totals derived from `usage_records` |
| `webhook_endpoints`, `webhook_deliveries` | Decision 9 |
| `worker_tokens`, `handler_registrations` | Decision 3 |

`usage_records` remains the only source for billing. Aggregates can always be rebuilt from it.

## 7. Code structure

`packages/runtime/src/index.ts` is split by concern with its exports unchanged: `runs`, `claims`, `completion`, `failure`, `control`, `approvals`, `effects`, `harness-ops`, `repair` and `usage`. One shared `assertFence` function replaces the repeated predicates, with the allowed control states as an explicit argument. That prevents a repeat of R-01. The split is a pure move in its own commit, with no behaviour change.

The reference workflow and scripted providers move behind a plugin registration that the production entry points do not load by default.

## 8. Service targets

**These are goals, not measurements.** M1 builds the load harness that tests them. The reference setup is one API, one scheduler and two workers on 4 vCPU and 8 GB, with a separate PostgreSQL of the same size.

| Measure | Target |
|---|---|
| Accepted run lost after any single process crash | 0 in 10,000 injected crashes |
| Duplicate commit for one step | 0 in the same campaign |
| `GET /v1/runs` p95 with 1 million runs in the tenant | under 150 ms |
| `POST /v1/runs` p95 | under 100 ms |
| Ready step to worker claim, p95, workers idle | under 500 ms |
| Sustained steps with no-op handlers | 200 per second |
| Recovery after a worker is killed | within lease duration plus 5 s |
| Work delayed in one tenant by another tenant's 10,000-run backlog | p95 claim delay under 2 s |

A production availability objective is set only after the system has run under observation.

## 9. Deployment

- **Local:** Compose bound to localhost, or `agentflow dev`.
- **Self-hosted:** a production Compose file first. A Helm chart only if users ask for one.
- **Hosted:** any container platform with managed PostgreSQL and Redis. No provider is selected; this needs approval because it costs money.
- **Migrations:** a one-off job with schema rights runs before the new version starts. Application roles lose those rights. Schema changes expand first and remove old structures in a later release.
- **Backups:** PostgreSQL point-in-time recovery. Redis needs none, because it is rebuilt from PostgreSQL.
