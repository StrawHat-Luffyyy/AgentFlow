# Load and fault measurements

Measured on 2026-12-29 at commit `e38f231` plus uncommitted changes, by `pnpm eval:load`. Raw results: `report.json`.

Machine: 12th Gen Intel(R) Core(TM) i5-12450H, 12 logical CPUs, 16 GB, win32 10.0.26300, Node v24.11.1, postgres (PostgreSQL) 17.12, Redis server v=7.4.12.

Setup: One API process (with the outbox dispatcher and the recovery scheduler) and two workers at concurrency 16 with 20 database connections each. Other settings are the defaults, except in the outage, partition and crash scenarios, which use leases of 1 to 2 s and faster recovery polls. They run on this machine and reach PostgreSQL and Redis through ports that Docker publishes. Everything shares the machine.

| Target | Measured | Result |
|---|---|---|
| 0 accepted runs lost in 10,000 injected crashes | 0 lost, 17 not succeeded and 0 never published of 5,991 accepted runs, 10,005 crashes | **Missed** |
| 0 duplicate commits in the same campaign | 0 duplicate commits, 10,005 crashes | Met |
