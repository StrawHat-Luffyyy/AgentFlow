# Project status

Last updated: 2026-12-30, on branch `feature/m3-webhooks`. Update this file in the same pull request that completes an item.

## Now

| | |
|---|---|
| Phase | M0, M1 and M2 merged. M3 in progress: the `/v1` API, customer-defined steps, plugins, the TypeScript SDK and the compiled CLI are merged, and webhooks are on this branch |
| Safe for untrusted clients | **No.** See [SECURITY.md](SECURITY.md) |
| Next | Merge webhooks, then the three templates and the timed trial (item 7), which needs five people |

## Milestones

| Milestone | State |
|---|---|
| M0 Safe foundation | Done |
| M1 Dependable at load | Merged, targets measured. The one missed target, delay behind another tenant's backlog, is met since M2 |
| M2 Tenants and identity | Done. Merged in pull request 11 as `4f10c57` |
| M3 Developer platform | In progress, see below |
| M4 MCP server | Not started |
| M5 Operable service | Not started |
| M6 Console | Not started |
| M7 Commercial readiness | Not started |

### M3 progress

In the order they build on each other. Each is a change of its own.

| Item | State |
|---|---|
| 1. `/v1` API, generated OpenAPI document, CI check for breaking changes (D-03) | Done. Merged in pull request 12 as `3b8c2d0`. The CI step has run on GitHub and passed |
| 2. Customer-defined steps and the remote worker protocol (D-01) | Done in the API, with an example worker. Merged in pull request 13 as `7af2d5e`. The SDK (item 4) makes it comfortable |
| 3. Provider and tool plugin interface; the reference workflow moves behind it (M-03, S-16) | Done, with an example plugin. Merged in pull request 14 as `ebeb9f7` |
| 4. TypeScript SDK (D-04). The console moves to `/v1` | Done, with an example worker. Merged in pull request 15 as `401dae9`. Not published: the package name is the owner's decision. |
| 5. Compiled CLI on the SDK: `init`, `dev`, `deploy`, `logs`, credential storage (D-07, S-19) | Done. Merged in pull request 16 as `910a5f5`. Not published, like the SDK. The credential store was tried on Windows only |
| 6. Webhooks (D-05) | Done, off until the operator sets `AGENTFLOW_WEBHOOK_KEY`. Tested against a receiver on this machine, not over the internet. They are sent from the API process until the egress role exists (M5). D-05 also names an event stream, which does not exist |
| 7. Three templates, and the timed trial with five people (D-10) | Not started |

### M2 progress

| Item | State |
|---|---|
| Organisations, projects, environments, tenant columns and backfill | Done |
| Scoped, expiring, rotatable API keys (S-08) | Done in the API. The CLI and console cannot manage keys yet |
| Members, invitations and roles (S-08) | Done in the API. No console screens yet (M6), invitations are not emailed, and there is no way to create a second organisation |
| Append-only audit log (S-09, S-18) | Done for sign-in, refused access, keys, members and webhooks. No retention limit yet (M5) |
| Row-level security (S-11) | Done for everything a request does. The worker and scheduler work across tenants and are not restricted by it |
| Quotas and fair claiming per environment (S-02, P-03) | Done. Limits on open runs, running steps and tokens per day; ready steps are shared between environments |
| Separation of duties for approvals (S-12) | Done. Off until the operator turns it on for an environment |
| Sign-up, OIDC sign-in, changing and resetting a password | Done, with console pages. Off until the operator configures them, except changing a password. Not tried against a real identity provider or mail server |

## Open P0 findings

| ID | Finding | State |
|---|---|---|
| S-01 | Tenant isolation bypass | Fixed, in two layers since migration 0022 |
| S-02 | No quotas or rate limits | Partly fixed. Requests per minute, open runs, running steps, tokens per run and per day, and allowed models can be capped per environment. Running steps and daily tokens are unlimited until the operator sets them, and request counts are per API process |
| S-03 | Vulnerable runtime dependencies | Fixed. No high or critical advisory remains |
| S-04 | Login requests stall the API | Fixed |
| S-05 | Fault injection in the production worker | Fixed |
| S-06 | Exposed default infrastructure | Fixed for the bundled files. A production Compose file is in M5 |
| R-01 | Pause fails the run during a model call | Fixed |
| R-02 | Cost budget not enforced for resolved model ids | Fixed |
| O-01 | No CI | Fixed. The checks are not required, so GitHub allows a merge while they fail |
| D-01 | No custom step handlers | Fixed: customers run their own steps on their own workers. Operators can add tools for agent steps as plugins |
| D-02 | No licence | Fixed: Apache-2.0 |

Also fixed in M0: R-03, R-07, R-08, R-11, R-12, S-07 (no idle timeout yet), S-10, S-15, S-17 (actor recorded, reason not), S-20, P-08 (cap only), M-04 and M-05. S-14 is partly fixed: the image runs as an unprivileged user without development packages.

Four moderate advisories remain: `cron-parser` and `semver` through BullMQ, and `postcss-selector-parser` (two) in the console's build tools. BullMQ pins `cron-parser` 4, and the fix is in 5.

Fixed in M1: R-04, R-05, R-06, R-09, R-10, R-13, R-14, P-01, P-02, P-05, M-01 and M-02. The load harness found three more problems, also fixed: a PostgreSQL restart ended any process with a transaction open, the lost-delivery query was quadratic in the backlog when statistics were stale, and the open-run quota held its lock for the whole of run creation.

Known limits after M1: the CLI's id-prefix lookup reads the owner's whole run list, and the console shows the newest 100 runs only.

### Behaviour changes to know about

- The console calls `/v1`, so it needs an API that has it. Update the API first, or both together. Signing in, accounts, `/ready`, `/runtime/providers`, `/reference-workflows/...` and the report PDF stay outside `/v1`.
- `pnpm openapi` also writes the SDK's types, and `pnpm openapi:check` fails if they are out of date.
- **Production no longer has the reference workflow** unless `AGENTFLOW_PLUGINS=@agentflow/research` is set for the API and every worker. Set it before upgrading if such runs are open there: without it their next step fails for good.
- Publishing a workflow version that names a handler or agent tool that is not installed answers `400`. An unknown agent tool used to be accepted and to fail the run.
- Agent tool results over 256 KiB fail the step unless the tool sets `maxResultBytes`.
- Workflows may have steps of kind `REMOTE`, which the customer's own workers run over `/v1/step-attempts`. A step whose handler no worker asks for waits until the run's deadline, five minutes by default.
- There is a new scope, `steps:execute`, and a role `worker` that holds only it and is for API keys. The `admin` role has the scope too. An admin key issued before this does not, so it can no longer issue admin keys or invite admins. Issue a new one.
- Steps on customers' workers count towards `max_running_steps`.
- Migration 0027 only adds: a step kind, a column, an index and three grants.
- The API is also served under `/v1`, where unknown fields and query parameters answer `400`. The paths without the prefix behave as before and stay for one minor release after `/v1` ships. A refused `/v1` request appears in the audit log with the prefix.
- People can change their password under Settings. Resets by email, sign-up and single sign-on are new and off; `.env.example` lists the settings. `pnpm reset-password <username>` prints a reset link where there is no email.
- Changing `AGENTFLOW_ADMIN_PASSWORD` also disconnects single sign-on from the administrator's account.
- A new username may no longer equal another account's email address.
- `pnpm limits <environment id> --separate-approvers on` stops whoever started a run from deciding its approvals, also through API keys. It is off by default, so a person working alone can still approve their own runs.
- Runs record who started them since migration 0025. The starter of an older run is unknown, so nobody can decide its approvals while the setting is on: cancel such a run and start it again.
- Migration 0022 creates the PostgreSQL role `agentflow_tenant`, so the login needs `CREATEROLE` or an administrator's help once (README §13.3). It also rebuilds the index behind the run list, which blocks writes to runs while it builds (0.7 s for 200,000 runs).
- The queue holds only what the workers are about to take. A backlog waits in `outbox` with `published_at` empty, so monitor that and not the queue's length.
- `GET /limits` shows an environment its limits. `AGENTFLOW_MAX_RUNNING_STEPS` and `AGENTFLOW_MAX_DAILY_TOKENS` are new and off by default; set both the same for the API and every worker.
- Requests may name an environment in `X-AgentFlow-Environment`. Without it nothing changes for existing credentials and the console administrator.
- Usernames are unique whatever their case. Migration 0023 stops if two existing ones differ only in case.
- The request limit counts per environment, so issuing more API keys does not raise it.
- Refused requests, dead keys and sign-ins are written to `audit_log` with the client's address. `audit_events` and `audit_log` refuse changes.
- Migration 0020 rewrites every tenant-owned row once and locks those tables until it commits. The API applies it on start, so plan a pause on a large database. It took 38 s for 200,000 runs with 1.0 million steps and events on a laptop.
- An approval's waiting time no longer counts towards the run's deadline. Waiting for reconciliation still does.
- `GET /runs` counts at most 10,000 runs in `total` and returns `nextCursor`.
- Agent tool calls stop after 30 s unless the tool sets `timeoutMs`.
- PostgreSQL statements, lock waits and idle transactions have limits (`DATABASE_*`), and requests answer `503 UNAVAILABLE` while PostgreSQL is unavailable.
- `WORKER_ID` is a prefix; each process adds a random suffix. `OUTBOX_POLL_MS` defaults to 100, was 500.

- A run with a cost limit now stops when a provider answers and the answer cannot be priced, including when it reports no usage. Calls that failed, timed out or were lost in a crash are counted but not charged, so real spend can exceed the limit by their cost.
- Truncated or filtered model output fails the step instead of passing as a result.
- Every run gets a budget of `AGENTFLOW_MAX_RUN_TOKENS` (1,000,000) unless it asks for less.
- `NODE_ENV=production` requires `DATABASE_URL` and `REDIS_URL`, turns the scripted providers off, and allows only the configured models.
- API paths are case-sensitive and take no trailing slash.
- Compose publishes its ports on `127.0.0.1` only.

## Decisions needed from the owner

| Decision | Recommendation | Needed by |
|---|---|---|
| Turn on private vulnerability reporting, which SECURITY.md relies on and which is off | Yes | M0 |
| Require the CI checks before merging to `main` | Yes | M1 |
| npm organisation and package names | Reserve before M3 ends | M3 |
| Authorisation server for a hosted service | Compare options at the start of M7 | M7 |
| Hosting, billing and email providers | Compare options at the start of M7 | M7 |

## Last verification

| Check | Result (suites and rehearsal on 2026-12-30, the rest on 2026-12-29) |
|---|---|
| Typecheck | Pass |
| Unit | 559 passed |
| Integration | 294 passed. The 6 live-provider tests were not run |
| Browser | 15 passed |
| Packed CLI | Installed by npm with the packed SDK in a new project outside the repository. `init`, `deploy` and `dev` worked there, `dev` restarted after changes and after a syntax error, and its key was revoked at the end |
| Packed SDK | Installed by npm, offline, in a new project outside the repository. It ran in plain Node, its declarations compiled, and killing its worker in mid-step left one committed result |
| Demo rehearsal (`pnpm demo:check`, not repeated for the SDK) | Every check held |
| Evaluation runner (M0, not repeated for M1) | Two trials (A1, E0 and E5) succeeded with no duplicate effect; a smoke test, not a campaign |
| Docker image (built again for the SDK, the rest from M0) | Builds (747 MB in M0, was 1.2 GB); API ready and worker running as `node` |
| CI workflow | Passed on the M0 pull request and on `main`. For M1, see its pull request |
| Dependency audit (M0, not repeated for M1) | 4 moderate; was 3 critical, 5 high, 12 moderate, 1 low |
| Secret scan of the git history (M0, not repeated for M1) | No findings (gitleaks 8.30.1) |
| Load targets | Six met, one missed. No accepted run was lost in 10,005 crashes, but 17 used up their attempts and failed, which the harness counts as a miss. See [ARCHITECTURE.md](ARCHITECTURE.md#8-service-targets) |
| Fair dispatch (M2) | One tenant's delay behind another's 10,000 runs fell from 19.6 s to 0.5 s at p95. It costs about 5% of throughput with no-op steps. The campaign measured 178 steps per second on a busy machine, below the target of 200, so that needs repeating on a quiet one. See [ARCHITECTURE.md](ARCHITECTURE.md#8-service-targets) |
| Tenancy cost (M2) | None measurable. Three alternating 20 s trials each: M1 (`f424bcf`) 223, 234 and 237 steps per second, with migration 0020 238, 285 and 221. The same machine recorded 449 for M1 earlier that day, so compare only within this row. Too short to count against the service target |
| Row-level security cost (M2) | Reads take 3 to 8 ms longer at the median, creating a run about the same. Tenant with 200,000 runs, the previous commit and this one alternating request by request, one client, p50 / p95 in ms: list 9.5 / 17.8 to 17.8 / 28.2, list failed 9.0 / 16.3 to 16.4 / 28.5, one run 6.9 / 10.2 to 11.7 / 16.4, create 21.9 / 37.8 to 23.5 / 38.2. Runtime functions called directly, not over HTTP, so not a measurement of the service target |
| Live providers | Not run, because they spend tokens |

## Log

- **2026-12-29:** Audit completed. Added AUDIT, THREAT_MODEL, SECURITY, ARCHITECTURE, ROADMAP, STATUS and AGENTS. No runtime code changed.
- **2026-12-29:** M0 implemented. Each reproduced finding in its scope has a regression test.
- **2026-12-29:** M0 merged as `9df6915`. Published the audit and threat model, which were held back until the fixes were on `main`.
- **2026-12-29:** The owner chose Apache-2.0. Added LICENSE and THIRD_PARTY_NOTICES.
- **2026-12-29:** M1 implemented. Added the load and fault harness (`pnpm eval:load`) and recorded its first results.
- **2026-12-29:** M1 merged as `237423f`.
- **2026-12-29:** M2 started with the tenancy schema (migration 0020). The backfill was rehearsed on a copy of a development database: 9 workflows and 23 runs, every existing column unchanged.
- **2026-12-29:** Added API keys with scopes, and the audit log (migration 0021).
- **2026-12-29:** Added row-level security (migration 0022). Measuring it found the count behind the run list reading every counted run from the table; the index now covers that.
- **2026-12-30:** Added members and invitations (migration 0023). Accounts made from an invitation have no personal organisation, so an invited or removed person cannot start runs at the installation's expense.
- **2026-12-30:** Added limits per environment and fair dispatch (migration 0024). The first version still left a newcomer waiting up to two step durations behind steps that take long, because the queue overfills when many workers free up together; deliveries whose turn comes first now go to its front.
- **2026-12-30:** Added separation of duties for approvals (migration 0025). Rehearsed on a copy of a development database with 23 runs and 15 approvals: no existing value changed.
- **2026-12-30:** Added sign-up, OIDC sign-in, and changing and resetting passwords (migration 0026), which completes the code of M2. Tested against a stand-in provider and mail server. Rehearsed on a copy of a development database: accounts unchanged, and the same number of runs and approvals.
- **2026-12-30:** M2 merged as `4f10c57`.
- **2026-12-30:** M3 started with the `/v1` API. Routes and OpenAPI document come from one table, and a check in CI refuses changes that are not additive.
- **2026-12-30:** The `/v1` API merged as `3b8c2d0`.
- **2026-12-30:** Added customer-defined steps and the remote worker protocol (migration 0027). A test kills a customer's worker process in the middle of a step: another finishes it, and one result is committed. Rehearsed on a copy of a development database with 23 runs and 161 steps: steps and attempts unchanged.
- **2026-12-30:** Customer-defined steps merged as `7af2d5e`.
- **2026-12-30:** Added the plugin interface (Decision 14) and moved the reference workflow behind it. No migration. The new HTTP client for plugins applies the outbound rules that webhooks will need too.
- **2026-12-30:** The plugin interface merged as `ebeb9f7`.
- **2026-12-30:** Added the TypeScript SDK (Decision 15) and moved the console to `/v1` through it. No migration and no change to the contract. The SDK is generated from the OpenAPI document, and is the first package that is compiled.
- **2026-12-30:** The TypeScript SDK merged as `401dae9`.
- **2026-12-30:** Added the compiled CLI (Decision 16) with `init`, `deploy`, `dev` and `logs`, on `/v1` through the SDK. Credentials moved to the operating system's store. No migration. One additive change to the contract: `version` is optional when a workflow version is created.
- **2026-12-30:** The compiled CLI merged as `910a5f5`.
- **2026-12-30:** Added webhooks (Decision 9, migration 0028), with verification in the SDK. The triggers cover every way a run can change, so no existing transition was touched. The contract gained eight operations and the scope `webhooks:manage`.
