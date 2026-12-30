# Security policy

## Current status

AgentFlow is pre-release software. **Do not expose it to the public internet or share one instance between parties who do not trust each other.** The features of milestone M2 in [ROADMAP.md](ROADMAP.md) exist and their security tests pass, but nothing caps what all accounts together can spend, and there are no production deployment files yet. The owner decides when to remove this notice.

There are no supported release versions yet. Fixes land on `main`.

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Use GitHub's private reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Include the affected version or commit, the steps to reproduce, and the impact you believe it has.

> Maintainer action: private vulnerability reporting must be switched on in the repository settings for this route to work. It has not been verified.

Test only against your own installation. Do not access other people's data, and do not run denial-of-service tests against systems you do not own.

## Running AgentFlow more safely today

These steps reduce risk. They do not make the current version safe for untrusted tenants.

1. Keep PostgreSQL and Redis off public interfaces, with real passwords. The bundled `docker-compose.yml` is for development: it uses published credentials and binds to `127.0.0.1`.
2. Put the API behind a reverse proxy that terminates TLS, and set `AGENTFLOW_TRUST_PROXY` to match it. Without that setting every client shares one login limit.
3. Set `NODE_ENV=production`. Session cookies are then always marked secure, the scripted test providers are off, and only the configured models are allowed.
4. Run `apps/worker/src/main.ts`, never `packages/evaluation/src/worker-main.ts`, which can kill itself on purpose.
5. Lower `AGENTFLOW_MAX_RUN_TOKENS`, `AGENTFLOW_MAX_OPEN_RUNS` and `AGENTFLOW_MAX_REQUESTS_PER_MINUTE` to what you need, and set a spending limit in your model provider's own console. AgentFlow does not cap total spend.
6. Treat one instance as one trust zone. Use separate instances for separate customers.
7. Keep `.env` out of version control and images. Changing the admin password and restarting the API signs that account's sessions out and disconnects its single sign-on.
8. Leave `AGENTFLOW_SIGN_UP` empty unless strangers should be able to start runs at your expense. If you turn it on, set `AGENTFLOW_SIGN_UP_DOMAINS`.

## What the design protects

These properties are implemented and covered by tests:

- Every query that takes an id from a caller also filters by that caller's identity. A test tries every route with another tenant's ids.
- Workers must claim work in PostgreSQL under a lease epoch. A stale or duplicated queue message cannot authorise execution.
- An external write whose outcome is unknown stops and waits for an operator. It is never resent automatically.
- Approval decisions bind to a hash of the proposal and payload, and are immutable in the database.
- Bearer tokens are stored as SHA-256 hashes and compared in constant time.

What AgentFlow does **not** claim: exactly-once effects on arbitrary external systems, resistance to prompt injection, or compliance with any certification.

## More detail

- [THREAT_MODEL.md](THREAT_MODEL.md): assets, actors, boundaries and controls
- [AUDIT.md](AUDIT.md): findings with evidence and priority
