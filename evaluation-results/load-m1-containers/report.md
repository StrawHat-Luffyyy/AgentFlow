# Load and fault measurements

Measured on 2026-12-29 at commit `e38f231` plus uncommitted changes, by `pnpm eval:load`. Raw results: `report.json`.

Machine: 12th Gen Intel(R) Core(TM) i5-12450H, 12 logical CPUs, 16 GB, win32 10.0.26300, Node v22.24.0, postgres (PostgreSQL) 17.12, Redis server v=7.4.12.

Setup: One API process (with the outbox dispatcher and the recovery scheduler) and two workers at concurrency 16 with 20 database connections each. Other settings are the defaults, except in the outage, partition and crash scenarios, which use leases of 1 to 2 s and faster recovery polls. They run in containers of node:22-alpine beside PostgreSQL and Redis. The client runs on this machine. Everything shares it.

| Target | Measured | Result |
|---|---|---|
| Ready step to worker claim p95 under 500 ms, workers idle | p95 113.2 ms over 500 steps | Met |
| 200 steps per second sustained with no-op handlers | 462 steps/s over 60 s; slowest 10 s: 443 steps/s. The backlog ran out inside the window, so the rate is a lower bound. | Met |
| GET /runs p95 under 150 ms with 1 million runs in the tenant | p95 27 ms for the slowest of 5 kinds of page (newest 50), 1,000,000 runs, 4 clients | Met |
| POST /runs p95 under 100 ms | p95 49.2 ms at 50 requests/s, 0 failed of 1000 | Met |
| Claim delay p95 under 2 s for one tenant while another has a 10,000-run backlog | p95 23.1 s over 50 runs behind 10,000. The queue is first in, first out for all tenants. Fair claiming is planned for M2. | **Missed** |
