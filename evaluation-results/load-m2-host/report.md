# Load and fault measurements

Measured on 2026-12-30 at commit `cc62ff0` plus uncommitted changes, by `pnpm eval:load`. Raw results: `report.json`.

Machine: 12th Gen Intel(R) Core(TM) i5-12450H, 12 logical CPUs, 16 GB, win32 10.0.26300, Node v24.11.1, postgres (PostgreSQL) 17.12, Redis server v=7.4.12.

Setup: One API process (with the outbox dispatcher and the recovery scheduler) and two workers at concurrency 16 with 20 database connections each. Other settings are the defaults, except in the outage, partition and crash scenarios, which use leases of 1 to 2 s and faster recovery polls. They run on this machine and reach PostgreSQL and Redis through ports that Docker publishes. Everything shares the machine.

| Target | Measured | Result |
|---|---|---|
| Ready step to worker claim p95 under 500 ms, workers idle | p95 158.1 ms over 500 steps | Met |
| 200 steps per second sustained with no-op handlers | 178 steps/s over 60 s; slowest 10 s: 153 steps/s | **Missed** |
| Recovery after a worker is killed within lease duration plus 5 s | slowest 18.0 s with a 15 s lease, over 16 steps | Met |
| Claim delay p95 under 2 s for one tenant while another has a 10,000-run backlog | p95 0.5 s over 50 runs behind 10,000 | Met |
| Claim delay p95 under 2 s for one tenant while another has a 10,000-run backlog of steps that take 1 s | p95 0.9 s over 50 runs behind 10,000 | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 480 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 511 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 597 accepted runs | Met |
| No accepted run lost and no duplicate commit after the outage | 0 lost, 0 duplicate commits, 0 not succeeded, 0 never published, of 375 accepted runs; 16 steps taken over from the cut-off worker | Met |
| 0 accepted runs lost in 10,000 injected crashes | 0 lost, 0 not succeeded and 0 never published of 124 accepted runs, 205 crashes. Fewer crashes than the target names, so it does not count as met. | **Missed** |
| 0 duplicate commits in the same campaign | 0 duplicate commits, 205 crashes | **Missed** |
