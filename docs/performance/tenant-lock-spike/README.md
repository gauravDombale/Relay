# Tenant lock measurement

Date: 2026-12-27 · Throwaway Phase 0 experiment, not product code · Supports [ADR 0004](../../adr/0004-lock-order-and-transition-functions.md)

## Question
Every state change must lock the tenant's row. Can one busy tenant still reach about 383 locked transactions per second?

## Method
- PostgreSQL 18.7 in Docker on an Apple M2 with 8 GB of memory; container limited to 1.5 GB. `fsync` and `synchronous_commit` on.
- `pgbench` with 20 clients and 4 threads, 8 s per variant, run one after another.
- Each transaction updates a run, a task and the tenant, and inserts one event.
- "Round trips" variants add a 0.5 ms sleep after each statement to imitate an application on the network.

## Results (transactions per second)

| Variant | Run 1 | Run 2 |
|---|---|---|
| A. Tenant first, round trips, 1 tenant | 187 | 192 |
| B. Tenant first, round trips, 50 tenants | 4,242 | 4,204 |
| C. Tenant last, round trips, 1 tenant | 1,266 | 1,249 |
| D. Tenant first, one function call, 1 tenant | 5,909 | 5,744 |
| E. Tenant last, one function call, 1 tenant | 6,856 | 6,185 |
| F. As D, five completions per call | 4,905 | 4,482 |

F completes five tasks per transaction, so it reaches about 22,400-24,500 completions/s. No transaction failed.

## Conclusion
Holding the lock across round trips misses the requirement by about half. One function call per transition exceeds it by about 15 times on this machine. Lock position matters much less.

## Limits
- One `fdatasync` took about 0.07 ms here. That is far faster than durable networked storage, because Docker's virtual disk hides the real cost. Production will be slower.
- The transactions are simplified: no children, attempts, constraints or row-level security.
- Runs are short, and the load generator shares the CPU with the database.
- The sleep only approximates network delay.

These numbers compare designs. They are not Relay performance results.

## Rerun
`./run.sh` takes about a minute and removes its container afterwards. `./run.sh 30` runs each variant for 30 s.
