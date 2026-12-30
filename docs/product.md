# Product requirements

Status: **Approved 2026-12-27.** See [progress](progress.md) for what is built. The name Relay was confirmed on 2026-12-27.

## Purpose

Relay runs multi-step workflows reliably. A team publishes a workflow as an immutable, versioned graph of tasks. Relay starts it on request or on a schedule, executes the tasks on a pool of workers, recovers when a worker dies, and shows exactly what happened.

## Actors

| Actor | Needs |
|---|---|
| Workflow author (editor) | Draft, validate and publish workflows; start and control runs |
| Operator (admin) | Diagnose failures, resolve ambiguous outcomes, manage schedules and limits |
| Viewer | Read workflows, runs and history |
| Tenant owner | Manage members, roles and API tokens |
| Service principal | Start and query runs from another system using a scoped token |
| Platform engineer | Deploy, scale, monitor, back up and restore Relay |

## User stories

| ID | Story | Accepted when | Release |
|---|---|---|---|
| S1 | As an author I publish a workflow version | Invalid graphs are rejected with precise errors; a published version never changes | R1 |
| S2 | As a service I start a run safely | Repeating a request with the same idempotency key returns the same run | R1 |
| S3 | As an operator I trust recovery | Killing a worker mid-task leads to the task being reclaimed and the run finishing | R1 |
| S4 | As an author I use fan-out and fan-in | A child starts only after every parent succeeds | R1 |
| S5 | As an author I configure retries | Transient errors retry with backoff, including across process restarts | R1 |
| S6 | As an operator I cancel a run | No new tasks start; in-flight work is signalled; the run ends `CANCELLED` | R1 |
| S7 | As a viewer I read the run timeline | Events appear in order, with attempts and failure reasons | R1 |
| S8 | As an operator I pause, resume and rerun | Pause blocks new claims; a rerun is always a new run | R2 |
| S9 | As an author I schedule a run | Several schedulers produce one firing, with defined DST and misfire behaviour | R2 |
| S10 | As an operator I handle an ambiguous external outcome | The task fails with `REVIEW_REQUIRED` and is never silently repeated | R2 |
| S11 | As an author I use a full web console | Create, publish, start, watch live, control | R2 |
| S12 | As a platform engineer I restore from backup | An isolated restore is run and its RPO and RTO recorded | R3 |

## Releases

Releases mark useful stopping points within the phases in the [specification](specification.md). R1 uses **one agreed exception**: building the read-only timeline (Phase 5) before the rest of Phase 4 is finished. All other gates keep their order, and the full Phase 4 and 5 gates still apply before R2.

| Release | Content |
|---|---|
| **R1: core engine** | Phases 1-3, then retries and cancel from Phase 4, then a read-only run timeline from Phase 5 |
| **R2: complete product** | Rest of Phases 4 and 5: schedules, pause, resume, rerun, fairness, full console |
| **R3: operations and evidence** | Phases 6-9: hardening, delivery, disaster recovery, benchmarks, release |

R1 is for local use only. Nothing is exposed publicly before the Phase 6 gate.

## Limits

| Limit | Initial value | Enforced |
|---|---|---|
| Nodes / edges / depth per workflow | 100 / 500 / 50 | Publish |
| Definition size | 1 MiB | Request and publish |
| Task input, task output | 256 KiB each | Worker and completion function |
| Attempts, including the first | 5 | Publish |
| Time per attempt | 15 min | Publish; database deadline |
| Run duration | 24 h default, configurable per workflow up to 7 days | Scheduler |
| Running tasks, open runs, ready tasks per tenant | 50, 1,000, 10,000 | Claim and start |
| Running tasks per run and per task type | None; optional | Claim |
| Stored data per tenant | 5 GiB | Start and saving a definition |
| Ready tasks in the whole system | 100,000 | Start, approximately |
| Completed run history | 30 days | Retention job in the scheduler, tested in slice 6.2 |
| Page size | 100 rows | API |

A child combining many large parent outputs can exceed its own input limit. This cannot be detected at publish time. The attempt fails permanently with `INPUT_TOO_LARGE`; it is not retried.

## Service level objectives

These are **targets, not results**. Each is evaluated only against the workload in the [capacity model](performance/capacity-model.md).

| Objective | Target | Window |
|---|---|---|
| Start-run latency, including commit | p95 ≤ 250 ms at 50 accepted starts/s | 10 min load test |
| Dispatch latency while capacity is available | p95 ≤ 2 s | 10 min load test |
| Throughput of short deterministic tasks | ≥ 250/s | 10 min load test |
| Reclaim after lease expiry | ≤ 10 s after a 30 s lease ends | Every chaos test |
| Accepted runs or committed transitions lost | 0, with the database intact | Every chaos test |
| Cross-tenant reads or writes | 0 | Every authorization test |
| API availability (HA design target only) | 99.9% | 30 days; error budget 43.2 min |
| Recovery point / recovery time | ≤ 5 min / ≤ 60 min | Restore exercise |

## Guarantees

- A run acknowledged with `202` is committed.
- Tasks execute **at least once**. After a lease expires, the old worker may still be running.
- Each attempt has at most one accepted outcome.
- Relay does **not** guarantee exactly-once external effects. Cancellation does not undo them.

## Non-goals

Arbitrary code or shell execution, dynamic or cyclic graphs, distributed transactions with external systems, active-active regions, billing, a compensation language, and exactly-once external effects.
