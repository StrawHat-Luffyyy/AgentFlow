# AgentFlow roadmap

Work is ordered so that each milestone leaves a usable, tested system. Finding ids refer to [AUDIT.md](AUDIT.md) and decisions to [ARCHITECTURE.md](ARCHITECTURE.md). Progress is tracked in [STATUS.md](STATUS.md).

Size is relative effort: S, M, L or XL. No dates are given, because team size and availability are not known.

## 1. Summary

| Milestone | Outcome | Size | Class |
|---|---|---|---|
| M0 Safe foundation | Known critical defects fixed, CI running | M | Essential |
| M1 Dependable at load | Backlogs, outages and long histories behave predictably | M | Essential |
| M2 Tenants and identity | Untrusted organisations can share an instance | XL | Essential |
| M3 Developer platform | A developer runs their own workflow and code | XL | Essential |
| M4 MCP server | AI clients can operate workflows safely | M | Essential |
| M5 Operable service | Deploy, observe, back up and upgrade with confidence | L | Essential |
| M6 Console | The console covers the platform and explains a run at a glance | L | Essential |
| M7 Commercial readiness | Metering, OAuth, data rights and administration | L | Essential for a hosted service |
| M8 Extensions | Parallel steps, schedules, Python SDK, templates | Open | Optional |

```
M0 --> M1 --> M2 --> M3 --> M4 --> M7
                |      |
                |      +--> M6
                +--> M5
```

**Two launch points.** After M5 (with M3 and M4), AgentFlow is a credible self-hosted product. After M7 it can be sold as a hosted service. The first does not depend on the second, so real users can shape the hosted product.

## 2. Priorities

| Priority | Work |
|---|---|
| **P0** | Cross-tenant bypass, pause failure, cost budget, basic limits, vulnerable dependencies, login stall, evaluation hooks, exposed infrastructure, CI, licence, custom step handlers |
| **P1** | Error classification, backlog behaviour, tenancy, API keys, audit log, `/v1` and OpenAPI, TypeScript SDK, webhooks, MCP, metrics, production image, retention, run timeline |
| **P2** | Lease-loss abort, replay from checkpoint, live updates, fairness tuning, runtime module split, templates, contributor documents |
| **P3** | Python SDK, Helm chart, hosted code execution, SSO and SCIM, multi-region |

## 3. Essential milestones

### M0: Safe foundation

Small, independent fixes. Each begins with a failing test.

| Item | Finding |
|---|---|
| Tenant checks inside every data-access query; strict, case-sensitive routing; a test covering every registered route | S-01 |
| Accept in-flight model responses and tool results while a pause is pending | R-01 |
| Price by requested model; stop when a cost-limited call cannot be priced | R-02 |
| Basic limits: requests per caller, open runs per owner, allowed provider and model list, default token budget | S-02 |
| Upgrade zod, Express's body-parser and `ws`; upgrade Vitest and Vite | S-03 |
| Asynchronous password hashing, per-IP login limit, trusted-proxy setting | S-04, S-10 |
| Hashed session tokens, revoked on password change | S-07 |
| Separate evaluation worker entry point | S-05 |
| Localhost bindings in Compose; explicit URLs required in production; non-root image; PDF concurrency cap | S-06, S-14, P-08 |
| Remote images blocked in rendered reports; security headers | S-15, S-20 |
| Transient error mapping; `/ready` timeout; truncated output fails the step; reconciler recorded | R-03, R-07, R-08, S-17 |
| GitHub Actions: typecheck, unit, integration, browser tests, dependency audit, secret scan, image build | O-01, S-13 |
| Licence file, contributor guide, corrected test counts in the README | D-02, D-11, M-05 |

**Done when:** every reproduction in the audit is a regression test that passes; CI passes on a pull request; no high or critical advisory remains in runtime dependencies, or each remaining one has a written justification.
**Migration:** one additive migration. It converts stored session tokens to hashes in place, so nobody is signed out.
**Needs from the owner:** licence choice, and permission to enable GitHub Actions and private vulnerability reporting.

### M1: Dependable at load

- Lost-delivery detection that recognises a waiting job (R-04).
- Dispatcher that drains full batches, claims rows with `SKIP LOCKED`, backs off, and sets aside poisoned rows (P-02, R-05).
- One transaction per repaired item (R-06).
- Statement and lock timeouts, configurable pool size (P-05).
- Page-first run listing, keyset cursors and supporting indexes (P-01).
- Cancel in-flight work on lease loss; enforced tool timeouts (R-09, R-10).
- Approval waiting time excluded from the execution deadline (R-13).
- A load and fault harness covering sustained backlog, Redis loss, PostgreSQL restart and network partition.
- Runtime module split with no behaviour change (M-01, M-02).

**Done when:** the harness reports against every engine target in ARCHITECTURE.md section 8, with raw results stored. Missed targets are recorded as missed.

### M2: Tenants and identity

- Organisations, projects and environments (Decision 2). Done, except that nobody can share one yet.
- Members, invitations and roles (Decision 2). Done.
- Scoped, expiring, rotatable API keys (Decision 8). Done.
- Row-level security as a second layer (S-11). Done.
- Append-only audit log for sign-in, access denial, keys, members and limits (S-09, S-18). Done.
- Per-environment quotas, concurrency and fair claiming (Decision 10, P-03). Done. Requests per minute stay the same for every environment.
- Separation of duties for approvals (Decision 12, S-12). Done, per environment and off by default.
- Email and password sign-up behind a configuration switch; OIDC sign-in (Decisions 7 and 13). Done, with changing and resetting a password. Off by default.

**Done when:** a generated test tries every endpoint with another tenant's ids and with every role; the row-level security tests pass with the application predicate deliberately removed; one tenant's backlog does not breach the isolation target for another.
**Migration:** additive, with a backfill rehearsed on a copy of real data. No column is dropped.

### M3: Developer platform

- `/v1` API with an OpenAPI document generated from the schemas and checked for breaking changes in CI (Decision 5). Done. The console and the CLI use it.
- Remote worker protocol: claim, heartbeat, complete, fail, with epochs (Decision 3). Done.
- TypeScript SDK: typed client, `defineWorkflow`, step handlers, worker (Decision 15). Done, but not published. Webhook verification is deferred until there are webhooks.
- CLI as a compiled package with `init`, `dev`, `deploy` and `logs`, and operating-system credential storage (D-07, S-19; Decision 16). Done, but not published.
- Webhooks with signing, retries, redelivery and outbound protections (Decision 9).
- Provider and tool plugin interface. Side-effect class is a required field for any tool that writes. Done (Decision 14).
- Three templates: agent with approval, idempotent external write, scheduled-style batch started by API.

**Done when:** on a clean machine, a person who has not seen the project goes from install to their own completed step in under 10 minutes, timed with at least five people; a killed customer worker causes no duplicate commit; the documentation examples run in CI.
**Needs from the owner:** package names and npm organisation. Nothing is published without approval.

### M4: MCP server

- Tools, transports and authentication as set out in Decision 6, using API keys first.
- Conformance tests for both supported protocol revisions.
- Manual checks in Claude, ChatGPT, Cursor and VS Code, with dates, versions and results published. No client is called supported before it is tested.
- Security tests for origin validation, scope limits, injected content in run output and cross-tenant ids.

**Done when:** each named client discovers, starts, follows and cancels a run, or its limitation is documented.

### M5: Operable service

- Structured logs with request, run and tenant ids, and content excluded by default.
- Metrics: queue depth and age, claim delay, step duration, retries, lease loss, provider errors, spend, webhook failures. Alert rules with a runbook for each.
- Start-up roles; migrations as a separate job; readiness per role (P-07, O-07).
- Small multi-stage image with health check, SBOM, signature and provenance.
- Configurable retention with batched deletion that never removes unresolved effects or billing records (P-04).
- Production Compose file including the console; backup, restore, upgrade and rollback guides.

**Done when:** a restore from backup is rehearsed and timed; an upgrade under load loses no run; every alert has been triggered on purpose once.

### M6: Console

Keep the current visual system: monochrome, typographic, few boxes, motion only when state changes.

- Run page led by a timeline that shows waiting, execution, retries, approvals and lease changes on one time axis, with input, output, logs and cost for the selected step.
- Live updates through server-sent events, with polling as fallback (U-03, P-09).
- Workflow list, version comparison, and an input form generated from the workflow's schema (U-04).
- Members, keys, webhooks, limits and audit log screens (U-01).
- Guided first run ending in a real completed run (U-05).
- Keyboard navigation, command menu, and empty, error and loading states for every screen.

**Done when:** WCAG 2.2 AA checks pass on core journeys; five developers can each find why a failed run failed without help; browser tests cover sign-up, key creation, run, approval and reconciliation.

### M7: Commercial readiness

- Metering derived from `usage_records` and run counts, with daily reconciliation.
- Plans and entitlements enforced through quotas. Billing sits behind an interface, with no provider chosen yet.
- OAuth 2.1 resource server for remote MCP and third-party applications (Decision 7).
- Tenant data export and verified deletion, including the backup policy.
- Tenant-supplied provider keys, encrypted with a managed key.
- Internal administration with least privilege, and every support access visible in the tenant's audit log.
- Status page, support process and incident plan. Terms, privacy policy and data-processing agreement written with legal advice.
- Independent penetration test.

**Done when:** usage totals match independently computed figures for a test month; a deleted tenant leaves no recoverable rows outside the documented backup window; penetration-test findings rated high or above are closed.
**Needs from the owner:** approval for every paid service, and legal review.

## 4. Optional future work

None of this is needed for a production launch. Each item needs evidence of demand.

| Item | Build it when |
|---|---|
| Parallel branches and conditions | Users work around linear steps |
| Fork a run from a checkpoint | Debugging long agent runs is a repeated request |
| Schedules, signals, sub-workflows | Common in user interviews; schedules are likely first |
| Python SDK | Python users ask. The worker protocol is language-neutral, so this can follow without engine changes |
| Listing in the official MCP registry | M4 is stable and publishing is approved |
| Helm chart, Terraform modules | Several users run Kubernetes |
| SSO with SAML, SCIM | A customer contract requires it |
| Hosted execution of customer code | Clear demand, and budget for real isolation |
| Multi-region | A contract requires residency or regional failover |
| Certification such as SOC 2 | Sales are blocked by its absence |

## 5. Product focus

**Who it is for first:** teams building agents that write to real systems and need human approval.

**What to lead with:** explicit handling of uncertain side effects, approvals bound to the exact payload, no repeated payment for completed model calls after a crash, and operation on PostgreSQL that a team already runs. These exist today and have evidence in README section 15.

**What not to claim:** exactly-once execution, higher throughput than established engines, or token savings beyond the measured scenarios.

**How to test demand early:** after M3, ask five teams to put one real workflow on a self-hosted instance. If they do not return to it, revisit the plan before building M7.

## 6. Rules for every milestone

1. Tests for a defect fail before the fix and pass after it.
2. Migrations are additive and reversible in effect. Anything destructive needs approval first.
3. Public claims cite stored evidence. Simulated and measured results stay separate.
4. Publishing, public deployment and paid services each need explicit approval.
5. Documentation changes in the same pull request as the behaviour.
6. STATUS.md is updated when an item lands.

## 7. Where each finding is handled

| Milestone | Findings |
|---|---|
| M0 | S-01 to S-07, S-10, S-14, S-15, S-17, S-20, R-01, R-02, R-03, R-07, R-08, R-11, R-12, O-01, P-08, D-02, D-11, M-04, M-05, M-07. Parts of S-13 |
| M1 | R-04, R-05, R-06, R-09, R-10, R-13, R-14, P-01, P-02, P-05, M-01, M-02 |
| M2 | S-08, S-09, S-11, S-12, S-18, P-03. Per-tenant part of S-02 |
| M3 | S-16, S-19, D-01, D-03, D-04, D-05, D-07, D-10, M-03 |
| M4 | D-06 |
| M5 | O-02 to O-08, P-04, P-06 (measure first), P-07. Rest of S-13 and S-14 |
| M6 | U-01 to U-06, P-09 |
| Optional | D-08, D-09, M-06 |
