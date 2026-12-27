# Phase 3 load check

Date: 2026-12-27 · Run it again with `npm run test:load` · Takes about 40 seconds

## Question
Does the real system keep up with the declared peak for a short time, and where does the time go?

## Method
- Apple M2, 8 CPUs, 8 GB of memory, Node 26.15.1. PostgreSQL 18.7 in Docker, limited to 512 MB, with `fsync` and `synchronous_commit` on.
- Real programs: 1 API, 4 workers with 10 slots each, 2 schedulers. Production settings for leases, polling and pools.
- Runs start over HTTP at a fixed rate, whether or not earlier requests have been answered. Latency counts from the moment a request was due.
- Each run has 5 tasks of 50 ms: one, then three in parallel, then one. Input and the first output are 1 KB.
- After each scenario the check fails unless every accepted run succeeded, each task was accepted exactly once, and all counters agree with their rows.

## Results at the declared peak: 50 runs/s for 15 s

| | 1 tenant, run 1 | 1 tenant, run 2 | 50 tenants, run 1 | 50 tenants, run 2 |
|---|---|---|---|---|
| Accepted starts/s | 49.9 | 50 | 50 | 50 |
| Start latency p50 / p95 / p99, ms | 9.9 / 43.6 / 58 | 14.7 / 66 / 78.3 | 6.1 / 41.7 / 621.3 | 5.6 / 7.1 / 11.5 |
| Tasks/s | 246 | 237 | 248 | 248 |
| Dispatch latency p50 / p95 / p99, ms | 10.7 / 51.5 / 84.4 | 13.8 / 245.7 / 310 | 3.3 / 68.7 / 235 | 2.6 / 14.5 / 25.9 |
| Mean time to claim, ms | 12.7 | 19.9 | 1.6 | 1.2 |
| Estimated mean lock wait, ms | 10.3 | 15.1 | 0.4 | 0.2 |
| Lost runs, repeated attempts | 0, 0 | 0, 0 | 0, 0 | 0, 0 |

## Results at twice the peak: 100 runs/s for 10 s, one run

| | 1 tenant | 50 tenants |
|---|---|---|
| Accepted starts/s | 99.7 | 100.1 |
| Start latency p50 / p95 / p99, ms | 8.2 / 25.7 / 37.8 | 4.6 / 781.5 / 1,221.7 |
| Tasks/s | 474 | 518 |
| Dispatch latency p50 / p95 / p99, ms | 34.8 / 246.7 / 292 | 4 / 372.9 / 503.4 |
| Estimated mean lock wait, ms | 7.3 | 0.2 |
| Lost runs, repeated attempts | 0, 0 | 0, 0 |

## Storage and heartbeats

| | Measured | Estimate in the [capacity model](capacity-model.md) |
|---|---|---|
| Stored per run, with indexes and 1 KB payloads | 16-23 KB | 18.4 KB, without large outputs |
| Write-ahead log per run | 36-39 KB | None |
| One heartbeat | 0.34 ms, 436 bytes of write-ahead log | None |

## What this shows
- The system kept up with the declared peak for 15 seconds. The offered load was 250 tasks/s, so the measured 237-248 is the load, not the maximum.
- With one tenant, most of the claim time is spent waiting for a lock. With 50 tenants the wait almost disappears. This matches the design: one lock per tenant.
- Slow requests vary a lot between runs. At twice the peak with 50 tenants, the p95 start latency was 782 ms, above the 250 ms target for the normal peak. The cause has not been investigated.

## Limits
- **The targets are not proven.** They require 10 minutes on stated hardware, which is Phase 8.
- The load generator, the programs and the database share one laptop.
- Commits are much faster here than on durable networked storage, because Docker's virtual disk hides the real cost. The [tenant lock measurement](tenant-lock-spike/README.md) and the capacity model explain why one tenant may miss the target there.
- Tables were nearly empty. Large tables, vacuum and long history are not covered.
- Lock wait is an estimate: the number of waiting requests, sampled every 100 ms, divided by the request rate.
