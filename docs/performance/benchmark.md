# Benchmark

Status: **the tool is ready.** The comparison of 1, 2 and 4 workers follows in slice 8.2.

```sh
npm run benchmark                                   # 4 workers, 50 tenants, 50 runs/s, three times
npm run benchmark -- --workers 1,2,4 --repeat 5 --name workers
```

Other options: `--tenants`, `--rate`, `--seconds`, `--warm-up`, `--fresh`, and `--setting name=value` for PostgreSQL. It needs Docker.

## Method

- **Workload:** the one declared in the [capacity model](capacity-model.md#declared-workloads). Five tasks of 50 ms per run, with 1 KB of input.
- **System:** the real programs, 1 API and 2 schedulers, on a new database for every repetition. PostgreSQL has the memory and settings of staging, and counts its statements.
- **Load:** runs are sent on time, whether or not earlier ones were answered. Latency counts from the moment a request was due. Five seconds of the same load come first and are not measured. Then PostgreSQL gathers statistics.
- **Order:** different numbers of workers take turns, so a computer that gets slower favours none of them.
- **Correctness:** it fails if an accepted run is missing or did not succeed, if a task was accepted twice, or if a counter disagrees with its rows.

The table shows the median of the repetitions, and the lowest and highest. The raw results go to `artifacts/benchmarks/`: computer, commit, settings, latencies, processor time and memory of each program every 5 s, what the connections waited for, and the slowest statements.

## When not to trust a result

The command warns beside each repetition if other programs were busy before, the processor was full, macOS moved memory to disk, the generator was late or could not send, or the computer ran on its battery. A warning does not remove a result, because then one could choose the good ones.

## Is it repeatable?

Two sets of three repetitions of 20 s on 2027-01-02, with the development stack stopped and the browser closed. Apple M2 with 8 GB, Docker with 3 GB. 4 workers, 50 tenants, 50 runs/s. Before statistics were gathered as described below.

| | First set | Second set |
|---|---|---|
| Tasks/s | 250.1 (249.7 to 250.6) | 248.3 (248.2 to 248.3) |
| Start p50 / p95, ms | 6.2 / 13.4 (9.5 to 16.6) | 6.3 / 8.8 (8.2 to 8.9) |
| Start p99, ms | 48.1 (47.6 to 67.6) | 14.9 (14.7 to 17) |
| Dispatch p95, ms | 19.6 (19.2 to 19.8) | 16.9 (16.6 to 17.1) |

Throughput and p50 repeat within 2%, and p95 within a few ms. **p99 does not repeat** and should not be compared. With little free memory nothing but throughput does: when macOS moved 6.4 GB, start p95 was 1,278 ms.

## The first minute of a new database

With one tenant, some runs had a dispatch p95 of several seconds and others of 60 ms. The same happened with the version of Phase 3, run in turns on the same day, in one of three runs each. So Relay had not become slower.

**Cause:** a new database has no statistics about its rows. PostgreSQL then guesses that a tenant has one row, and may read all tasks of the tenant to find the children of one. This happens while the tenant's lock is held, so everything else waits. Recorded plans show one statement that read 4,445 tasks to find none, and the last such plan in the second in which PostgreSQL gathered its first statistics by itself. It looks every minute.

| 1 tenant, 4 workers, 50 runs/s | With statistics, 5 repetitions | `--fresh`, 4 repetitions |
|---|---|---|
| Tasks/s | 248.8 (248 to 253.3) | 247.4 (237.1 to 251.3) |
| Start p95, ms | 17.4 (15.5 to 20.7) | 143.1 (102.2 to 151) |
| Dispatch p95, ms | 24.9 (20.9 to 30.2) | 1,902.8 (1,623.6 to 2,852.1) |

So the benchmark now gathers statistics after the first seconds, and `--fresh` leaves that out. For Relay, this concerns a new installation with one busy tenant, for about a minute. Nothing is lost, but tasks wait. Whether to prevent it is decided in slice 8.5.

## Limits

- Generator, programs and database share one laptop. This compares variants and finds bottlenecks. It does not prove the [targets](../product.md#service-level-objectives).
- Docker's disk confirms writes much faster than storage that survives a loss of power.
- macOS does not say when it slows the processor because of heat.
- On Linux, processor time is counted in whole seconds, and moved memory is not reported.
