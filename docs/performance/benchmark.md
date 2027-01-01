# Benchmark

Status: **the tool is ready, the results are not.** The comparison of 1, 2 and 4 workers follows in slice 8.2. The numbers below only test the tool.

```sh
npm run benchmark                                   # 4 workers, 50 tenants, 50 runs/s, three times
npm run benchmark -- --workers 1,2,4 --repeat 5 --name workers
```

Other options: `--tenants`, `--rate`, `--seconds`, `--warm-up`. It needs Docker.

## Method

- **Workload:** the one declared in the [capacity model](capacity-model.md#declared-workloads). Five tasks of 50 ms per run, with 1 KB of input.
- **System:** the real programs, 1 API and 2 schedulers, on a new database for every repetition. PostgreSQL has the memory and settings of staging, and counts its statements.
- **Load:** runs are sent on time, whether or not earlier ones were answered. Latency counts from the moment a request was due. Five seconds of the same load come first and are not measured.
- **Order:** different numbers of workers take turns, so a computer that gets slower favours none of them.
- **Correctness:** it fails if an accepted run is missing or did not succeed, if a task was accepted twice, or if a counter disagrees with its rows.

The table shows the median of the repetitions, and the lowest and highest. The raw results go to `artifacts/benchmarks/`: computer, commit, settings, latencies, processor time and memory of each program every 5 s, what the connections waited for, and the slowest statements.

## When not to trust a result

The command warns beside each repetition if other programs were busy before, the processor was full, macOS moved memory to disk, the generator was late or could not send, or the computer ran on its battery. A warning does not remove a result, because then one could choose the good ones.

## First runs, 2027-01-02

Apple M2 with 8 GB, Docker with 3 GB, 15 s each, with the development stack, an editor and a browser open.

| 4 workers, 50 runs/s | 50 tenants, first set | 50 tenants, second set | 1 tenant |
|---|---|---|---|
| Tasks/s | 250.9 (247.9 to 252.3) | 247.8 (247.3 to 250.9) | 236.3 (192.5 to 248.4) |
| Start p50, ms | 5.8 (5.8 to 7.9) | 6.3 (6.3 to 15.9) | 41.2 (29.3 to 60.6) |
| Start p95, ms | 29.3 (13.7 to 40.7) | 12.9 (12.1 to 1,277.6) | 189.1 (88.6 to 191.5) |
| Dispatch p95, ms | 26.2 (20.1 to 38.6) | 20.7 (18.7 to 627.2) | 2,087 (651 to 3,528) |
| Moved between memory and disk | 239 to 1,043 MB | 345 to 6,374 MB | 67 to 367 MB |

- **Throughput and medians repeat, slow requests do not yet.** The worst repetition is the one in which macOS moved 6.4 GB. So the computer needs free memory before slice 8.2.
- **One tenant is a bottleneck.** On average 9 to 13 requests waited for its lock, while about one connection worked. Dispatch p95 is around the target of 2 s. The [Phase 3 check](phase-3-load.md) measured 52 and 246 ms. Whether Relay became slower since, or the computer did, is not known. Slice 8.2 has to find out.

## Limits

- Generator, programs and database share one laptop. This compares variants and finds bottlenecks. It does not prove the [targets](../product.md#service-level-objectives).
- Docker's disk confirms writes much faster than storage that survives a loss of power.
- macOS does not say when it slows the processor because of heat.
- On Linux, processor time is counted in whole seconds, and moved memory is not reported.
