# AgentFlow threat model

Assumption: AgentFlow is reachable from the public internet and used by clients who do not trust each other. Finding ids (S-01, R-02 and so on) refer to [AUDIT.md](AUDIT.md). Milestones (M0 to M7) refer to [ROADMAP.md](ROADMAP.md).

> The disclosure note in AUDIT.md applies here too.

Review this document whenever a new entry point, credential type, tenant-supplied URL or code-execution path is added.

## 1. What needs protecting

| Asset | Why it matters |
|---|---|
| Tenant data: run inputs, prompts, model output, tool payloads, reports | Confidential customer content |
| Authority to act: approvals, reconciliation, run control | Causes real external effects |
| Platform provider keys and spend | Direct financial loss |
| Credentials: API keys, sessions, webhook secrets, tenant provider keys | Lead to all of the above |
| Execution integrity: epochs, checkpoints, idempotency records | The product's core promise |
| Audit evidence | Needed to investigate and to prove what happened |
| Availability of the shared queue, database and workers | One tenant can affect all |

## 2. Actors

| Actor | Capability assumed |
|---|---|
| Anonymous internet client | Can reach public endpoints at volume |
| Malicious tenant | Valid account, full knowledge of the API, reads the source code |
| Compromised API key or agent | Acts with a legitimate credential's scope |
| Malicious content | Text in inputs, sources or tool results that tries to steer a model |
| Malicious webhook or tool endpoint | Controls DNS, redirects, timing and response bodies |
| Compromised dependency or CI job | Code execution at build or run time |
| Insider or operator | Database or host access |

## 3. Trust boundaries

```
 internet client / console / CLI / MCP client
        |  (1) authentication, tenant resolution, limits; customer workers also enter here
        v
      API  ----(2) tenant-scoped queries---->  PostgreSQL   (source of truth)
        |                                          ^
        | (3) operation reference only             | (4) fenced claim and commit
        v                                          |
      Redis ------------------------------------> worker
                                                   |
                          (5) prompts leave        |  (6) tool calls and webhooks leave
                          v                        v
                    model provider         customer endpoint
```

Isolation failed at boundaries 1 and 2 until M0 put the tenant in every query. Boundary 3 is well designed: a forged or replayed job cannot authorise work, because eligibility is checked again in PostgreSQL. A customer's worker comes in through boundary 1 like any client: it calls us, we never call it. Boundary 6 does not exist yet and will be the most dangerous one when it does.

## 4. Threats by category (STRIDE)

Status: **Mitigated**, **Partial**, **Open**, or **Future** (arises with planned features).

### Spoofing

| Threat | Status | Control |
|---|---|---|
| Guessing the admin password | Mitigated (S-04, S-10) | Existing throttle, plus a per-IP limit and correct proxy handling (M0) |
| Stolen session outlives a password change | Mitigated (S-07); no idle timeout yet | Hashed tokens and revocation (M0) |
| Account taken over through sign-up or the identity provider | Mitigated. The password is chosen by whoever reads the address's mail, and a provider identity is never matched by address | Emailed single-use links; connecting a provider needs the password; PKCE, state and nonce |
| Finding out who has an account | Mitigated for sign-up, reset and sign-in, which answer the same either way. Accepting an invitation still tells whether a username is taken | Same answer, work done after it |
| Password reset link in the wrong hands | Partial. Whoever reads the mail has the account, for up to an hour after a request | Single use, expiry, stored by hash, every session ended, notice to the address |
| Leaked API key | Mitigated (S-08). Keys that a leaked admin key created must be revoked separately | Expiry, rotation, last-used data, one-step revocation, recognisable prefix for secret scanners (M2) |
| Forged approver identity in the request body | Mitigated | Identity comes from the credential; tested |
| MCP token issued for another service | Future | Validate audience and issuer; never forward tokens (M4, M7) |
| Forged webhook to a customer | Mitigated, if the receiver verifies | HMAC signature over id, timestamp and body; `verifyWebhook` in the SDK; secrets derived and not stored (M3) |

### Tampering

| Threat | Status | Control |
|---|---|---|
| Cross-tenant modification through URL variants | Mitigated in two layers (S-01, S-11) | Tenant predicate in every query, row-level security, and a route test matrix that also passes with the predicates removed |
| Stale worker commits after losing its lease | Mitigated, for customers' workers too | Fencing epochs |
| One worker settles a step that another claimed | Mitigated | An attempt belongs to the key that claimed it, and its id is random |
| Leaked worker key | Partial. It can take the environment's remote steps, read their inputs and return false results, until it is revoked | The key reaches nothing else; expiry and revocation; the attempt records which key claimed it |
| Forged queue message | Mitigated | Claim is re-checked in PostgreSQL. Redis still needs authentication (S-06) |
| Changing an approved payload | Mitigated | Hash match and immutability triggers |
| Rewriting history | Mitigated against the application (S-18). The login owns the tables, so whoever holds it can still turn triggers off | Append-only triggers on `audit_events` and `audit_log`; the role that requests run as may only read and add |
| Malicious dependency | Partial (S-13) | CI audit, lockfile policy, pinned actions, SBOM, provenance (M0, M5) |

### Repudiation

| Threat | Status | Control |
|---|---|---|
| A reviewer denies an approval | Mitigated | `decided_by` and decision id are stored |
| An operator denies a reconciliation | Partial (S-17): actor recorded, reason not | Record actor and reason (M0) |
| No trace of access or key changes | Mitigated (S-09). Unknown tokens and ids of other tenants are refused but not recorded | Tenant audit log |

### Information disclosure

| Threat | Status | Control |
|---|---|---|
| Cross-tenant reads | Mitigated in two layers (S-01, S-11). SQL injection could leave the second one, because the login may reset its role | As under tampering |
| Usable sessions in a database backup | Mitigated (S-07) | Store hashes only (M0) |
| Secrets in prompts, logs or traces | Partial | Structured logs with an allowlist of fields; payload capture off by default (M5) |
| Response cache shared across tenants | Mitigated | Cache scope is run or workflow version, both owner-bound. Covered by a cross-tenant test |
| Tenant content kept forever | Open (P-04) | Retention and deletion (M5, M7) |

### Denial of service

| Threat | Status | Control |
|---|---|---|
| Login flood blocks the event loop | Mitigated (S-04) | Asynchronous hashing with a concurrency cap (M0) |
| Many sign-ups to multiply the token limit | Partial. Sign-up is off by default and needs a daily token limit, but that is per organisation and nothing caps the total | Domain list, emails limited per address and client; a cap for the installation is later work |
| Unlimited runs or spend | Partial (S-02): ceilings per environment on open runs, running steps and tokens per day. The last two are unlimited until the operator sets them. Calls already in flight can pass the token limit, and requests are counted per API process | Rate limits, quotas, hard spend ceiling |
| One tenant fills the shared queue | Mitigated (P-03): dispatch shares the queue between environments. One with very long steps can still hold every worker slot unless its running steps are limited | Fair dispatch, per-tenant concurrency |
| A customer's worker holds claims or polls without pause | Mitigated within its environment | A deadline for each attempt, however often the lease is renewed; requests and running steps limited per environment |
| Backlog amplification | Open (R-04) | Correct lost-delivery detection (M1) |
| Expensive list queries | Open (P-01) | Keyset pagination and indexes (M1) |
| PDF rendering exhausts memory | Partial (P-08) | Concurrency cap, separate role (M0 cap, M5 role) |

### Elevation of privilege

| Threat | Status | Control |
|---|---|---|
| Requester approves their own request | Mitigated where the operator turns it on (S-12); off by default. It compares accounts and keys, so a second account or a key from someone else gets around it | Separate approvers per environment, following API keys to whoever issued them |
| Broad scopes on every credential | Mitigated (S-08): keys and members are scoped. A configured credential and the console administrator still hold nearly everything, in their own organisation only | Scoped keys, member roles |
| Access kept after leaving an organisation | Mitigated. Membership is read on every request, and removal revokes the invitations the person left open. API keys they created keep working unless the administrator asks for them to be revoked; the answer names them | Per-request membership check, `revokeKeys` |
| Intercepted invitation | Partial. Whoever holds the token can use it, once, for up to 30 days | Single use, expiry, revocation, audit entry for whoever accepted. Emailing invitations is later work |
| Customer code escapes into the platform | Avoided by design | Customer code runs in customer-operated workers, never in ours. Their output is stored and passed on as data |
| Container breakout as root | Partial (S-14): runs as `node` | Non-root user, read-only filesystem, dropped capabilities (M0 user, M5 rest) |
| Crash switch through environment | Mitigated (S-05) | Remove evaluation hooks from the production entry point (M0) |

## 5. Agent-specific threats

Model output is untrusted input. No prompt wording is treated as a security control.

| Threat | Rule |
|---|---|
| Injected text makes a model call a dangerous tool | Agent steps can call only read-only tools. Writes are separate steps with declared effect classes. Keep this rule in the SDK |
| Injected text changes what gets published | Approval binds to a hash of the exact payload, and the reviewer sees that payload |
| Tool arguments chosen by the model reach an internal service | Arguments are validated against a schema. The `fetch` a tool is given reaches its declared hosts only and never a private address (section 6). Tenant-scoped credentials do not exist yet: a plugin uses the operator's |
| A plugin does something harmful | Accepted: it is the operator's code, with all the rights of the process. Tenants cannot install one |
| A tool returns so much text that it takes over the context or the budget | Results are limited to 256 KiB unless the tool sets another limit |
| Data exfiltration through tool arguments or rendered images | Destination allowlists per tool, exact host names only. Data can still leave in a request to an allowed host. The console must not load remote images from model output. Fixed in M0 (S-20) |
| Runaway loops and spend | Turn limits, attempt deadlines and budgets that fail closed (R-02) |
| An MCP client acts beyond the user's intent | Separate read, run and approve scopes. Approval and reconciliation are off by default for MCP credentials |
| Workflow content returned through MCP steers the calling model | Return tenant content as clearly delimited data, never in tool descriptions or server instructions |

## 6. Outbound requests (required before webhooks or HTTP tools ship)

1. HTTPS only, ports 443 and 8443, no credentials in URLs.
2. Resolve DNS once, reject private, loopback, link-local, multicast and metadata ranges in IPv4 and IPv6, then connect to the address that was checked.
3. Do not follow redirects. If a tool needs them, apply every rule again at each hop.
4. Limit connection time, total time and response size.
5. Send from a network segment with no route to PostgreSQL, Redis or cloud metadata.
6. Sign deliveries. Receivers reject timestamps more than five minutes old and deduplicate by event id.

`createOutboundFetch` (`packages/harness/src/outbound.ts`) applies rules 1 to 4 for plugins' tools and writes. It refuses a host if any of its addresses is not public. Webhooks go through it too, and are signed (rule 6): `verifyWebhook` in the SDK refuses requests more than five minutes old, and receivers must skip event ids they have handled. What a delivery failed with is reported as a code, so that it does not describe the operator's network. Rule 5 depends on the deployment and is not met yet (M5): webhooks are sent by the API process, which can reach PostgreSQL and Redis. Trusted code can still use the global `fetch`, which has none of this. The older `createHttpTargetValidator` satisfies only the allowlist part.

## 7. OWASP API Security Top 10 (2023) mapping

| Risk | State today |
|---|---|
| API1 Broken object level authorization | Passes the route test matrix, also with the application's own predicates removed (S-01, S-11) |
| API2 Broken authentication | Partial (S-08) |
| API3 Broken object property level authorization | No finding; schemas are explicit |
| API4 Unrestricted resource consumption | Partial (S-02) |
| API5 Broken function level authorization | Partial: self-approval is possible unless the operator turns on separate approvers (S-12) |
| API6 Unrestricted access to sensitive business flows | Partial (S-02) |
| API7 Server side request forgery | Plugins' requests follow the rules above; there is no route by which a tenant supplies a URL |
| API8 Security misconfiguration | Partial: no production deployment files yet (M5) |
| API9 Improper inventory management | Partial: `/v1` is versioned and described by a generated OpenAPI document (D-03). The older paths still answer beside it |
| API10 Unsafe consumption of APIs | Partial: provider responses are normalised and bounded by turn, and truncated output fails the step |

## 8. Accepted risks

| Risk | Reason |
|---|---|
| A person with write access to PostgreSQL can alter state | PostgreSQL is the trust root. Mitigated by access control, backups and later an external audit export |
| Prompts are visible to the configured model provider | Inherent to the product; must be stated in customer terms |
| A workflow author can approve in a single-person organisation | Separation of duties is off by default. The operator can turn it on for an environment |
