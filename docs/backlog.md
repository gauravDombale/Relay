# Backlog

Each phase ends at its gate in the [specification](specification.md). Each item is one reviewable slice, with its tests written first. Items marked **added** were agreed on 2026-12-27.

## R1: core engine

### Phase 1: foundation
| ID | Slice | Accepted when |
|---|---|---|
| 1.1 | Workspace, strict TypeScript, lint, format, package boundaries | A forbidden import fails lint |
| 1.2 | Validated configuration, redacted logging, correlation IDs | A missing setting stops startup; a canary secret never reaches the logs |
| 1.3 | Compose, Postgres, database roles, migration runner | Migrate from empty works; runtime roles cannot change the schema |
| 1.4 | API, scheduler and worker skeletons with health and shutdown | Readiness fails without the database; SIGTERM exits cleanly |
| 1.5 | Real-Postgres test harness | A forced error proves rollback |
| 1.6 | CI: checks, tests, dependency, secret and image scans, SBOM | Clean clone passes |

### Phase 2: domain and secure API
| ID | Slice | Accepted when |
|---|---|---|
| 2.1 | Graph compiler, references, canonical hash | Property tests cover cycles, limits and hostile paths |
| 2.2 | Transition table and retry policy | Every valid and invalid pair is tested |
| 2.3 | Tenancy schema, forced RLS, roles | Two-tenant and pool-reuse tests pass at the database level |
| 2.4 | OIDC login, sessions, CSRF, API tokens, development fixture | Tampered, expired and revoked credentials fail; production config refuses the fixture |
| 2.5 | Drafts, publish, versions, audit, OpenAPI | Concurrent edits conflict; versions cannot change |
| 2.6 | `start_run` with quotas and idempotency | 50 concurrent identical requests create one run; a failure leaves no rows |

### Phase 3: distributed execution
| ID | Slice | Accepted when |
|---|---|---|
| 3.1 | Task SDK, registry, effect classes, demo handlers | Unknown versions are rejected |
| 3.2 | `claim_tasks` | Competing clients never claim a task twice or exceed a quota |
| 3.3 | `complete_task`, fan-out and fan-in, run completion | F7 and F8 pass; the SQL and domain parity test passes |
| 3.4 | Worker loop, heartbeat, abort, drain | F3, F6 and F10 pass |
| 3.5 | Lease sweep, basic retry promotion, reconciliation | F4, F5 and F9 pass |
| 3.6 | Run, task, attempt and event queries | Stable pages under concurrent writes |
| 3.7 | **Added:** basic metrics and a short load check | Lock wait, claim latency and throughput recorded with hardware details |

### Slices from Phases 4 and 5
| ID | Slice | Accepted when |
|---|---|---|
| 4.1 | Retry classification, backoff, exhaustion, skip propagation | F11 and F12 pass |
| 4.2 | Cancel | F13 passes |
| 4.3 | Fake idempotent provider and `REVIEW_REQUIRED` | F14 and F15 pass |
| 5.1 | Sign-in, run list and read-only timeline, using polling | A viewer can follow a recovered run; another tenant is denied |

**R1 demo:** start the fan-out workflow, kill a worker, watch the task recover, and see the lost attempt next to the accepted one in the timeline.

The demo originally asked to *show the rejected stale result in the timeline*. That contradicts the specification (section 6, step 5: "Stale events never mutate history") and F6, so there is nothing stored to show. The page explains the rule instead, and the F6 tests prove it.

## R2: complete product
| ID | Slice |
|---|---|
| 4.4 | Pause and resume |
| 4.5 | Full rerun; **added** rerun from failed, with acknowledgement of ambiguous nodes |
| 4.6 | Run and task-type concurrency, fairness, backpressure |
| 4.7 | Schedules, DST and misfires; **added** overlap policy |
| 4.8 | **Added:** run timeout |
| 4.9 | **Added:** read-only list of a tenant's failed tasks, the "dead-task view" of the specification |
| 5.2 | Workflow editor, graph view, versions, start form |
| 5.3 | Live events with replay |
| 5.4 | Controls, schedules, members, tokens, audit; **added** creating a workspace |
| 5.6 | **Added:** run search and worker status, which the specification asks for; built before 5.5 |
| 5.5 | Accessibility, mobile and error states |

## R3: operations and evidence

### Phase 6: hardening
| ID | Slice | Accepted when |
|---|---|---|
| 6.1 | Limits per address for requests and sign-in, a client address that cannot be faked, response headers, misuse tests | One address is refused with 429 while others are served; faked addresses change nothing; slow, oversized and malformed requests are refused |
| 6.2 | Retention with an audit record: runs after 30 days, expired keys and sessions, old audit events | Only finished, old runs disappear, in bounded batches; storage is given back; claims go on meanwhile; a stream after a gap says `resync` |
| 6.3 | Tracing from the request to the attempt through stored context; the same IDs in the logs | One trace shows a run that was started by the API and finished by a worker, also after a retry; Relay works when the collector does not |
| 6.4 | The missing metrics, the optional monitoring stack, dashboards and alerts | An injected failure raises its alert, and the alert ends after the repair; the stack stays within 768 MB |
| 6.5 | Runbooks, drain under load, search for planted secrets, review of the threat model | Each alert has a runbook that was followed once; the gate's list is complete |

The specification also asks for an outgoing allowlist for an HTTP handler. Relay has no handler that sends requests, so there is nothing to restrict yet. Adding one requires that control and its tests first.

### Phase 7: delivery and recovery
| ID | Slice | Accepted when |
|---|---|---|
| 7.1 | Releases: all images built once from a commit, a file with their exact IDs, and the version in logs, metrics and traces | Something that was not committed cannot get in; a replaced image is refused; no release contains the development login |
| 7.2 | A local staging stack with production settings: HTTPS in front, encrypted database connections, a real sign-in, private networks | It is set up by one command from a release, and a smoke test passes; nothing but the HTTPS address can be reached |
| 7.3 | Upgrade and rollback of a running system, with the migration as a separate step | The previous version works on the new schema; under load, no accepted run is lost and no request is refused because of the change |
| 7.4 | Backups with continuous archiving, encrypted, and a restore into an empty system | RPO and RTO are measured in a restore that was really done; a broken or old backup is noticed |
| 7.5 | Design and costs for high availability, runbooks for upgrade and restore, review of the threat model | The gate's list is complete, and nothing on one computer is called highly available |

7.2 needs a program that ends HTTPS, and 7.4 probably one for backups. Each is a new part of the architecture, so it needs a decision record and the owner's approval first. Paid resources and a public deployment are not part of this phase without a separate decision.

### Phase 8: benchmark, chaos and scaling
| ID | Slice | Accepted when |
|---|---|---|
| 8.1 | A repeatable benchmark with a fixed workload, which records the hardware, the load on processor, memory and database, and the raw results | The same command gives comparable results twice; it fails if an accepted run is lost; a busy computer is reported |
| 8.2 | 1, 2 and 4 workers compared; the declared peak for 10 minutes; overload; a noisy tenant | The point where more load brings nothing is found and explained; each target stands beside what was measured |
| 8.3 | The same with at least 1 million old tasks: query plans, sizes, retention and vacuum | Each frequent query has a plan without a scan of a large table, or a written reason |
| 8.4 | `npm run test:chaos`: the failures of the matrix under load, and a standby that takes over | No accepted run is lost and no result is accepted twice, or the report says where that is not so |
| 8.5 | Tuning of what was measured, the same workload before and after, the report and the gate | Each change is backed by a measurement; missed targets are listed with what would help |

The benchmarks run on the development laptop, by decision of the owner on 2027-01-02.

### Later phases
| Phase | Slices |
|---|---|
| 9 | License, documentation, recorded demo, tagged release |
