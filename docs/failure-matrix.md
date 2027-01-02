# Demo workflow and failure matrix

Status: every row has automated tests that run in CI. Search the tests for the number, for example `(F5)`. For F18, the tests prove the order in which tenants are served; the time under a real flood is in the [benchmark](performance/benchmark.md#noisy-tenant). Evidence for each phase is in [progress](progress.md).

## Demo workflow

```mermaid
flowchart LR
  fetch --> extract --> notify
  fetch --> classify --> notify
```

| Node | Effect class | Demonstrates |
|---|---|---|
| fetch | `PURE` | Configurable delay and transient failures |
| extract, classify | `PURE` | Parallel execution on different workers |
| notify | `IDEMPOTENT` | Fan-in, and deduplication at a durable fake provider |

Handlers are deterministic. The node's `config` selects a delay and failures to inject. Deduplication needs `demo.notify` version 2, which has a real effect at the demo provider; version 1 only pretends. `demo.charge` version 2 is its `NON_IDEMPOTENT` counterpart.

## Failure matrix

| # | Failure | Expected result | Phase |
|---|---|---|---|
| F1 | API crashes before `start_run` commits | No run exists; a client retry creates one | 2 |
| F2 | API crashes after commit, before responding | A retry with the same key returns the same run | 2 |
| F3 | Worker dies before its claim commits | The task stays `READY` | 3 |
| F4 | Worker dies after claiming, before executing | Lease expires; the task is reclaimed | 3 |
| F5 | Worker dies during execution | Same as F4; the attempt is recorded as `LEASE_EXPIRED` | 3 |
| F6 | Worker stalls past its lease, then completes | `STALE`; no state change and no second terminal event | 3 |
| F7 | Completion commits but the response is lost | A retry returns `ALREADY_RECORDED` | 3 |
| F8 | Both parents of a node complete at once | The child becomes `READY` exactly once | 3 |
| F9 | Postgres restarts | Processes reconnect; committed work is intact | 3 |
| F10 | Worker loses the database for longer than its lease | The handler is aborted and its result discarded | 3 |
| F11 | Scheduler dies between failure and retry | The retry remains stored and another scheduler promotes it | 4 |
| F12 | Attempts are exhausted | Task `FAILED`, descendants `SKIPPED`, other branches continue | 4 |
| F13 | Cancel races with claim or completion | One order wins; no task is claimed after cancel commits | 4 |
| F14 | Worker dies after `notify` succeeds, before commit | The retry uses the same key; the provider records one effect | 4 |
| F15 | The same, for a `NON_IDEMPOTENT` handler | `FAILED` with `REVIEW_REQUIRED`; no retry | 4 |
| F16 | Two schedulers see the same due schedule | One firing and one run | 4 |
| F17 | Schedulers are down across several firings | The misfire policy applies | 4 |
| F18 | One tenant floods the queue | Other tenants keep meeting the dispatch target | 4 |
| F19 | A graceful shutdown exceeds its drain deadline | Remaining tasks are aborted and later reclaimed | 4 |
| F20 | The event stream disconnects | The client resumes from its last event, without gaps or duplicates | 5 |
| F21 | **Added:** a run passes its deadline, also while paused or without a worker | It is cancelled once, with the reason `RUN_TIMEOUT`; nothing further starts | 4 |
| F22 | **Added:** the trace collector is away, hangs or refuses | Runs finish as before and every process stops in time; the loss is counted and logged | 6 |
| F23 | **Added:** a release is replaced under load, with a new migration | No request is refused, no accepted run is lost, no task runs twice, and a live stream misses nothing | 7 |
| F24 | **Added:** a release is taken back after its migration | The version before works on the new schema, as in F23 | 7 |
| F25 | **Added:** a new release does not start | The old one goes on in the same containers; nothing was switched | 7 |
| F26 | **Added:** the database is lost at the worst moment, just before changes are archived | It comes back in a new place, with at most 5 min of work missing and within 60 min; only the end is missing, open runs go on, and a task that may have run is not repeated without a person | 7 |
| F27 | **Added:** a backup or a part of the log is changed or missing | The next check finds it, and an alert is raised | 7 |

Every engine test also checks that no accepted run is missing, counters match the rows, event sequences have no gaps, and each task has at most one terminal event. Tests use explicit barriers and bounded waits, not arbitrary sleeps.
