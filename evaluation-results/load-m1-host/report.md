# Load and fault measurements

Measured on 2026-12-29 at commit `e38f231` plus uncommitted changes, by `pnpm eval:load`. Raw results: `report.json`.

Machine: 12th Gen Intel(R) Core(TM) i5-12450H, 12 logical CPUs, 16 GB, win32 10.0.26300, Node v24.11.1, postgres (PostgreSQL) 17.12, Redis server v=7.4.12.

Setup: One API process (with the outbox dispatcher and the recovery scheduler) and two workers at concurrency 16. They run on this machine and reach PostgreSQL and Redis through ports that Docker publishes. Everything shares the machine.

| Target | Measured | Result |
|---|---|---|
| Ready step to worker claim p95 under 500 ms, workers idle | p95 134.1 ms over 500 steps | Met |
| 200 steps per second sustained with no-op handlers | 449 steps/s over 60 s; slowest 10 s: 373 steps/s | Met |
| Recovery after a worker is killed within lease duration plus 5 s | slowest 18.2 s with a 15 s lease, over 16 steps | Met |
| GET /runs p95 under 150 ms with 1 million runs in the tenant | p95 20.9 ms for the slowest of 5 kinds of page (newest 100 (the console)), 1,000,000 runs, 4 clients | Met |
| POST /runs p95 under 100 ms | p95 56.8 ms at 50 requests/s, 0 failed of 1000 | Met |
| Claim delay p95 under 2 s for one tenant while another has a 10,000-run backlog | p95 19.6 s over 50 runs behind 10,000. The queue is first in, first out for all tenants. Fair claiming is planned for M2. | **Missed** |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 1302 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 1314 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 1314 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 1014 accepted runs; 16 steps taken over from the cut-off worker | Met |
