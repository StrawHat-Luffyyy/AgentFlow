# Project status

Last updated: 2026-12-29, against `9df6915`. Update this file in the same pull request that completes an item.

## Now

| | |
|---|---|
| Phase | M0 merged. Owner decisions outstanding |
| Safe for untrusted clients | **No.** See [SECURITY.md](SECURITY.md) |
| Next | M1 in [ROADMAP.md](ROADMAP.md) |

## Milestones

| Milestone | State |
|---|---|
| M0 Safe foundation | Merged. Open: licence |
| M1 Dependable at load | Not started |
| M2 Tenants and identity | Not started |
| M3 Developer platform | Not started |
| M4 MCP server | Not started |
| M5 Operable service | Not started |
| M6 Console | Not started |
| M7 Commercial readiness | Not started |

## Open P0 findings

| ID | Finding | State |
|---|---|---|
| S-01 | Tenant isolation bypass | Fixed. Second layer (row-level security) in M2 |
| S-02 | No quotas or rate limits | Partly fixed. Requests per minute, open runs, tokens per run and allowed models are capped per caller. Request counts are per API process, and total spend is not capped |
| S-03 | Vulnerable runtime dependencies | Fixed. No high or critical advisory remains |
| S-04 | Login requests stall the API | Fixed |
| S-05 | Fault injection in the production worker | Fixed |
| S-06 | Exposed default infrastructure | Fixed for the bundled files. A production Compose file is in M5 |
| R-01 | Pause fails the run during a model call | Fixed |
| R-02 | Cost budget not enforced for resolved model ids | Fixed |
| O-01 | No CI | Fixed. The checks are not required, so GitHub allows a merge while they fail |
| D-01 | No custom step handlers | Open, planned for M3 |
| D-02 | No licence | Open, needs an owner decision |

Also fixed in M0: R-03, R-07, R-08, R-11, R-12, S-07 (no idle timeout yet), S-10, S-15, S-17 (actor recorded, reason not), S-20, P-08 (cap only), M-04 and M-05. S-14 is partly fixed: the image runs as an unprivileged user without development packages.

Four moderate advisories remain: `cron-parser` and `semver` through BullMQ, and `postcss-selector-parser` (two) in the console's build tools. BullMQ pins `cron-parser` 4, and the fix is in 5.

### Behaviour changes to know about

- A run with a cost limit now stops when a provider answers and the answer cannot be priced, including when it reports no usage. Calls that failed, timed out or were lost in a crash are counted but not charged, so real spend can exceed the limit by their cost.
- Truncated or filtered model output fails the step instead of passing as a result.
- Every run gets a budget of `AGENTFLOW_MAX_RUN_TOKENS` (1,000,000) unless it asks for less.
- `NODE_ENV=production` requires `DATABASE_URL` and `REDIS_URL`, turns the scripted providers off, and allows only the configured models.
- API paths are case-sensitive and take no trailing slash.
- Compose publishes its ports on `127.0.0.1` only.

## Decisions needed from the owner

| Decision | Recommendation | Needed by |
|---|---|---|
| Licence | Apache-2.0 | M0 |
| Turn on private vulnerability reporting, which SECURITY.md relies on and which is off | Yes | M0 |
| Require the CI checks before merging to `main` | Yes | M1 |
| npm organisation and package names | Reserve before M3 ends | M3 |
| Authorisation server for a hosted service | Compare options at the start of M7 | M7 |
| Hosting, billing and email providers | Compare options at the start of M7 | M7 |

## Last verification

| Check | Result on 2026-12-29 |
|---|---|
| Typecheck | Pass |
| Unit | 376 passed |
| Integration | 97 passed, 6 live-provider tests skipped |
| Browser | 10 passed |
| Demo rehearsal (`pnpm demo:check`) | Every check held |
| Evaluation runner | Two trials (A1, E0 and E5) succeeded with no duplicate effect; a smoke test, not a campaign |
| Docker image | Builds (747 MB, was 1.2 GB); API ready and worker running as `node` |
| CI workflow | All four jobs passed on the M0 pull request; the run on `main` also passed |
| Dependency audit | 4 moderate; was 3 critical, 5 high, 12 moderate, 1 low |
| Secret scan of the git history | No findings (gitleaks 8.30.1) |
| Load targets | Not tested; the harness is part of M1 |
| Live providers | Not run, because they spend tokens |

## Log

- **2026-12-29:** Audit completed. Added AUDIT, THREAT_MODEL, SECURITY, ARCHITECTURE, ROADMAP, STATUS and AGENTS. No runtime code changed.
- **2026-12-29:** M0 implemented. Each reproduced finding in its scope has a regression test.
- **2026-12-29:** M0 merged as `9df6915`. Published the audit and threat model, which were held back until the fixes were on `main`.
