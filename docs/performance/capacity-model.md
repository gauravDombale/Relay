# Capacity model

Status: **estimates.** The [Phase 3 load check](phase-3-load.md) measured 16-23 KB stored and 36-39 KB of write-ahead log per run on small tables. The [benchmark](benchmark.md) measured 15.1 KB and 47.6 KB per run over 30,000 runs. Slice 8.3 measures large tables.

## Declared workloads

| | Peak | Steady state |
|---|---|---|
| Purpose | 10-minute load test | Sizing 30-day retention |
| Run starts | 50/s | 1/s average |
| Tasks per run | 5 | 5 |
| Tasks | 250/s | 5/s |
| Task duration | 50 ms, deterministic | Same |
| Payload | 1 KB input and output | Same |
| Tenants | 1 (worst case) and 50 | 50 |

## Rows per run

| Table | Rows | Assumed bytes each | Total bytes |
|---|---|---|---|
| workflow_runs | 1 | 600 | 600 |
| task_runs | 5 | 900 | 4,500 |
| task_edges | 5 | 120 | 600 |
| task_attempts | 5 | 250 | 1,250 |
| run_events (3 for the run, 2 per task) | 13 | 300 | 3,900 |
| idempotency_keys | 1 | 300 | 300 |
| audit_events | 1 | 350 | 350 |
| **Total** | **31** | | **11,500** |

Adding an assumed 60% for indexes gives **18.4 KB per run**. The 900 bytes per task excludes most of a 1 KB output; larger payloads must be added separately.

## Growth

| | 10-minute peak | 30 days steady | 30 days at peak |
|---|---|---|---|
| Runs | 30,000 | 2.59 M | 129.6 M |
| Tasks | 150,000 | 12.96 M | 648 M |
| Events | 390,000 | 33.7 M | 1.68 B |
| Rows | 930,000 | 80.4 M | 4.02 B |
| Storage | 0.55 GB | 47.7 GB | 2.38 TB |

**Conclusion:** 30 days of retention at the peak rate is not a goal of v1. Peak is a burst target.

**Payload worst case:** 250 tasks/s, each writing the maximum 256 KiB, is 62.5 MiB/s, or about 37 GiB in 10 minutes. Per-tenant stored-byte limits are therefore required.

## Tenant lock

At peak with one tenant: 250 completions + 50 starts + 83 claim batches (three tasks each) = **383 lock acquisitions/s**, or 2.6 ms each on average, including commit.

| Commit time | Rough ceiling per tenant | Meets 383/s |
|---|---|---|
| 0.07 ms (this laptop's Docker disk) | 5,909/s measured | Yes |
| 1 ms | < 1,000/s | Yes |
| 3 ms | about 330/s | **No**; needs batched completion |

The laptop's commit time is far faster than durable networked storage, so its result must not be used to predict production.

## Workers

At 50 ms per task plus an assumed 20 ms of claim and completion overhead, 250 tasks/s needs 250 × 0.07 = **17.5 busy slots**.

| Workers (10 slots each) | Theoretical maximum | Expected against target |
|---|---|---|
| 1 | 143 tasks/s | Misses |
| 2 | 286 tasks/s | Little headroom |
| 4 | 571 tasks/s | Meets, if the database keeps up |

Measured on the development laptop: 177, 355 and 686 tasks/s ([benchmark](benchmark.md#more-workers)). The overhead was about 6 ms and not 20.

## Test environment

| | Development machine | Benchmark machine |
|---|---|---|
| CPU / memory | Apple M2, 8 cores, 8 GB | To be chosen before Phase 8 |
| Docker allocation | 8 CPUs, about 3 GB | To be recorded |

Running the load generator and the system on this laptop makes them compete for CPU. Results from it are for finding regressions, not for claiming the targets.

## To measure

Actual row and index sizes, WAL per run, commit time, lock wait, heartbeat cost, vacuum behaviour, and query plans with at least 1 million seeded tasks.
