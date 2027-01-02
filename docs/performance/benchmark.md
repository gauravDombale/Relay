# Benchmark

Status: **measured on 2027-01-02 on a laptop.** Large tables follow in slice 8.3, and tuning in 8.5.

```sh
npm run benchmark                                   # 4 workers, 50 tenants, 50 runs/s, three times
npm run benchmark -- --workers 1,2,4 --repeat 5 --name workers
```

`npm run benchmark:api` puts load on the API with k6, while workers execute what it starts. It was tried on macOS only.

Other options: `--noisy`, `--tenants`, `--rate`, `--seconds`, `--warm-up`, `--fresh`, and `--setting name=value` for PostgreSQL. It needs Docker.

## Method

- **Workload:** the one declared in the [capacity model](capacity-model.md#declared-workloads). Five tasks of 50 ms per run, with 1 KB of input.
- **System:** the real programs, 1 API and 2 schedulers, on a new database for every repetition. PostgreSQL has the memory and settings of staging, and counts its statements.
- **Load:** runs are sent on time, whether or not earlier ones were answered. Latency counts from the moment a request was due. Five seconds of the same load come first and are not measured. Then PostgreSQL gathers statistics.
- **Order:** different numbers of workers take turns, so a computer that gets slower favours none of them.
- **Correctness:** it fails if an accepted run is missing or did not succeed, if a task was accepted twice, or if a counter disagrees with its rows.

The table shows the median of the repetitions, and the lowest and highest. The raw results go to `artifacts/benchmarks/`: computer, commit, settings, latencies, processor time and memory of each program every 5 s, what the connections waited for, and the slowest statements.

## When not to trust a result

The command warns beside each repetition if other programs were busy before, the processor was full, macOS moved memory to disk, the generator was late or could not send, or the computer ran on its battery. A warning does not remove a result, because then one could choose the good ones.

## Targets and results

The declared peak, 50 runs/s of 5 tasks, for 10 minutes each. 4 workers, 1 API, 2 schedulers. Commit `9ef37eb`, one run each, Apple M2 with 8 GB. [Raw results](results/).

| [Objective](../product.md#service-level-objectives) | Target | 50 tenants | 1 tenant |
|---|---|---|---|
| Start latency p95, at 50 starts/s | 250 ms | 11.6 ms | 12.6 ms |
| Dispatch latency p95 | 2 s | 18.9 ms | 19.6 ms |
| Throughput | 250 tasks/s | 250, all that was offered | 250, all that was offered |
| Accepted runs lost | 0 | 0 of 30,000 | 0 of 30,000 |
| Attempts repeated | | 0 | 0 |

**This laptop meets these targets. It does not prove them for production:** its disk confirms a commit in well under a millisecond, and storage that survives the loss of a machine needs longer. The use of the processor stayed level over the 10 minutes. The database filled its 768 MB after about 5 minutes, which is mostly its file cache.

## Noisy tenant

50 tenants together start 20 runs/s. One more tenant starts 200 runs/s, far more than it may. 4 workers, 20 s, three repetitions, commit `a76c90e`.

| The 50 others | Alone | Beside the noisy one | Target |
|---|---|---|---|
| Dispatch p95, ms | 31.5 (31.3 to 34.3) | 26 (25.4 to 27.5) | 2,000 |
| Start p95, ms | 13.6 (13.6 to 13.7) | **211 (158 to 347)** | 250 |

- **Their tasks do not wait (F18).** The noisy tenant waits for itself, about 8 s at p95, and gets 429 once 1,000 of its runs are open.
- **Starting a run does get slower for everyone,** and missed the target in one of three repetitions. The requests of the noisy tenant wait for its own lock, and each holds one of the API's 10 database connections meanwhile. The others then wait for a connection. As a test, the API got 40 connections: p95 fell from 210 and 171 ms to 26 and 35 ms. More connections only move the limit, so slice 8.5 has to look for a better answer.

## Overload

- **More than the workers can do:** one tenant starts 200 runs/s and there is 1 worker. 1,000 runs are kept open, the rest is refused with 429, and the worker goes on at its maximum of 178 tasks/s. Starts stay fast, 19 ms at p95. Every accepted run finished.
- **The most of one tenant** is between 456 and 498 tasks/s with 4 workers. All its changes wait for one lock. That is about twice the declared peak, on this computer.

## API

k6 with 50 starts/s and a growing number of reads of four kinds: a list of 50 runs, a run, its tasks and its events. 1 API process, 50 tenants, about 50 older runs each.

| Reads offered | Reads answered | Read p95, ms | Start p95, ms | Processor of the computer |
|---|---|---|---|---|
| 200/s | 200/s | 3.5 to 5 | 8.4 | 30% |
| 1,000/s | 999/s | 4.8 to 5.5 | 11.6 | 52% |
| 2,500/s | 2,001/s | 150 to 152 | 252 | 96% |
| 5,000/s | 2,311/s | 111 to 112 | 185 | 95% |

No request failed. From about 2,000 reads/s the computer is full, and k6 itself is part of that. k6 had at most 200 requests open, so the last two rows show what 200 waiting clients see. They do not show what happens with more.

## More workers

Commit `e2edae0`, 2027-01-02, Apple M2 with 8 GB, 50 tenants. 20 s and three repetitions at 50 runs/s, otherwise 15 s and two. Medians, with the lowest and highest where they matter. [Raw results](results/).

| Tasks/s | 1 worker | 2 workers | 4 workers | 8 workers |
|---|---|---|---|---|
| Offered 250 | **177** (172 to 179) | 250 | 251 | |
| Offered 500 | | **356** (349 to 362) | 499 | 491 (486 to 497) |
| Offered 1,000 | | **355** (350 to 359) | **686** (683 to 688) | **905** (822 to 987) |

Bold: the workers could not keep up, so this is the most they can do. Every accepted run finished, and none was refused.

| Dispatch p95, ms (target 2,000) | 1 worker | 2 workers | 4 workers | 8 workers |
|---|---|---|---|---|
| Offered 250 | 4,433 | 38 | 34 | |
| Offered 500 | | 2,968 | 131 (22 to 240) | 231 (16 to 446) |
| Offered 1,000 | | 12,957 | 3,290 | 1,007 (122 to 1,893) |

- **Up to 4 workers, Relay scales almost evenly:** 177, 355 and 686 tasks/s, so 4 workers do 3.9 times the work of one. Each slot needs about 56 ms for a task of 50 ms. The limit is the number of slots: a worker used less than a tenth of a processor.
- **The declared peak of 250 tasks/s needs 2 workers** on this computer. The [model](capacity-model.md#workers) expected 143, 286 and 571 tasks/s, because it assumed 20 ms of overhead per task instead of 6.
- **With 8 workers, this laptop is the limit.** 1,370 tasks/s would be even scaling, and 905 were reached. The processor was 92 to 94% busy, of which the database used about 4.7 of 8 CPUs. Its connections mostly waited to write the log. The load generator runs on the same computer, so Relay's own limit is not known.
- At 500 tasks/s, 8 workers are not better than 4. They only ask more often.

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
- Two repetitions say little about how much a result varies, and the 10 minutes ran once per case.
- macOS moved 4 to 7 GB between memory and disk during each of the 10 minutes, so the slowest requests may be slower than they have to be.
- The single tenant's maximum was measured before its code was committed.
- Docker's disk confirms writes much faster than storage that survives a loss of power.
- macOS does not say when it slows the processor because of heat.
- On Linux, processor time is counted in whole seconds, and moved memory is not reported.
