# Progress

**Current phase:** 8, benchmark, chaos and scaling. **State:** Phases 0 to 7 are complete and approved; R1 is part of them. Phase 8 has five slices; 8.1 and 8.2 are built.

## Phase 0 checklist

| Deliverable | Document |
|---|---|
| Full specification | [specification.md](specification.md) |
| Requirements and objectives | [product.md](product.md) |
| High-level design | [architecture.md](architecture.md) |
| Low-level design | [low-level-design.md](low-level-design.md) |
| Decisions | [adr/](adr/) 0001-0007 |
| Dependencies | [dependencies.md](dependencies.md) |
| Threat model | [security/threat-model.md](security/threat-model.md) |
| Capacity | [performance/capacity-model.md](performance/capacity-model.md) |
| Demo and failures | [failure-matrix.md](failure-matrix.md) |
| Backlog | [backlog.md](backlog.md) |

## Checks performed, 2026-12-27

| Check | Result |
|---|---|
| Proposed npm set resolves with strict peers | Failed at first (`openapi-typescript` against TypeScript 6); passes with an override |
| `npm audit` on the resolved set | 0 known vulnerabilities |
| API client generation on TypeScript 6.0.3 | Passed on a small sample |
| [Tenant lock measurement](performance/tenant-lock-spike/README.md), two runs | 187 and 192 tx/s with round trips; 5,909 and 5,744 with one call |

## Owner decisions, 2026-12-27

Agreed and applied to the [specification](specification.md):

- State transitions run as single database function calls. The lock order is unchanged.
- R1 scope, with the read-only timeline built before the rest of Phase 4.
- Additions: run timeout, schedule overlap policy, rerun from failed, and a Phase 3 load check.
- 30-day retention sized for steady load; peak is a 10-minute burst.
- Docker Compose v5, and Keycloak as the local identity provider.
- The name stays **Relay**.
- AGENTS.md shortened; its detail moved to the specification.

**Phase 0 gate: approved.** ADRs 0001-0007 are accepted and Phase 1 may start.

## Phase 1 evidence, 2026-12-27

Run from a fresh clone of GitHub at commit `d3ecf5d`, on an Apple M2 with 8 GB of memory.

| Gate requirement | Result |
|---|---|
| Install, format, lint, types, build | Pass |
| Unit tests | 29 of 29 |
| Contract tests | 6 of 6 |
| Integration tests on PostgreSQL 18.7 | 19 of 19 |
| Compose starts, migrates, becomes ready, stops | Pass; every container exits with code 0 |
| Transaction rollback | Proven for application errors, database errors, swallowed errors and lost connections |
| Secrets | None in container logs, test logs or Git history |
| npm advisories and signatures | 0 known vulnerabilities; signatures verified |
| Image scan | 0 critical; 11 high entries (5 CVEs) with no Debian fix available. Reviewed: accepted until a fix exists ([ADR 0008](adr/0008-foundation-tooling.md)) |
| Unbuilt commands | `test:e2e`, `test:chaos`, `test:load` and `demo:seed` fail on purpose |

### Problems the tests found, now fixed

- Secrets attached to child loggers were not redacted.
- The slow-request limit did nothing, because Node ignores it when the headers timeout is longer.
- The image scan hid findings that have no fix. Switching to a minimal image removed most of them.

### Not covered yet

- Processes only report health. Workflow features begin in Phase 2.
- TLS to PostgreSQL is required in production settings, but has not been tested against a TLS server. Planned for Phase 7.
- Images are built and tested on ARM locally and on x86 in CI.

## Phase 2 evidence, 2026-12-27

Run from a fresh clone of GitHub at commit `d80d53b`, on the same computer as Phase 1.

| Gate requirement | Result |
|---|---|
| Cycles, limits and bad references are rejected | Pass; property tests on random graphs, 94.88% branch coverage of `domain` |
| Published versions cannot change | Pass; refused for the API role, and by a trigger for the table's owner |
| Competing drafts are protected | Pass; of 8 simultaneous saves, 1 wins and 7 get 412 |
| Two tenants are isolated, including in the database | Pass; through the API and with direct SQL that has no `WHERE` clause |
| Identical simultaneous starts create one run | Pass; 50 requests, 1 run |
| A failed start leaves nothing | Pass; for an error in the last statement, a killed connection and a lock timeout |

| Check | Result |
|---|---|
| Unit, contract and integration tests | 83, 7 and 92; all pass, none skipped |
| Deliberate mistakes in `start_run` | 4 of 4 caught by the tests |
| Sign-in through a real Keycloak 26.8.4 | Pass, with `npm run test:sign-in` |
| Typed client generated from the OpenAPI document | Type-checks on TypeScript 6.0.3 |
| Secrets in Git history or container logs | None found |
| npm advisories | 0 known vulnerabilities |

### Problems the checks found, now fixed

- Under heavy load, a database that stopped answering was reported as an internal error. It is now a 503, so clients know to retry. No run was lost or half-written in the tests of this case.
- The compiler hid unknown handlers when a dependency was also wrong.
- The 1 MiB definition limit was documented but not enforced exactly.

### Not covered yet

- Nothing executes runs. A started run stays `QUEUED` until Phase 3.
- There are no request rate limits (Phase 6) and no total storage limit per tenant (slice 4.6).
- The Keycloak check is run by hand, not in CI.
- Start latency has not been measured. The target is checked in Phase 3 and Phase 8.

**Phase 2 gate: approved.** The notes above describe the state at that gate.

## Phase 3 evidence, 2026-12-27

| Slice | State |
|---|---|
| 3.1 Handler interface and demo handlers | Done |
| 3.2 Claims with leases and fences | Done |
| 3.3 Recording results, child readiness, skipping | Done |
| 3.4 Worker loop, heartbeat, abort, drain | Done; F3, F6, F7, F10 and the worker's part of F19 are tested |
| 3.5 Lease sweep, retry promotion, reconciliation | Done; F4, F5 and F9 are tested with real processes, `SIGKILL` and a PostgreSQL crash |
| 3.6 Run, task, attempt and event queries | Done; pages stay complete while runs start and progress |
| 3.7 Metrics and a short load check | Done; [results and limits](performance/phase-3-load.md) |

Checked from a fresh clone of GitHub at commit `6f8de59`, on the same computer as before. Three recovery tests and one extra check in an existing test were added afterwards.

| Gate requirement | Result |
|---|---|
| At least 2 real workers run the sample graph, and fan-in waits | Pass; with 2 worker containers, `notify` always ran last |
| A worker is killed in the middle of a task | Pass; the container got `SIGKILL`, the second attempt began 32.9 s after the first, and the run succeeded |
| A stale completion is rejected | Pass; a worker container was frozen until another had finished its tasks. When it woke up, its results were `STALE` and no event was added |
| No duplicate accepted completion | Pass; also with 6 schedulers and with results that race against lease expiry |
| No accepted run is lost | Pass; for killed workers, a PostgreSQL crash and the load check |
| Recovery within 10 s after a 30 s lease ends | 2.4 and 2.9 s in two measured cases |
| Load check with hardware details | [Recorded](performance/phase-3-load.md); the 10-minute targets are **not** proven |

| Check | Result |
|---|---|
| Unit, contract and integration tests in the clone | 92, 7 and 260; all pass, none skipped |
| The same tests on the working tree with those additions | 92, 7 and 263; all pass, none skipped |
| Deliberate mistakes in claiming, heartbeats, completion and recovery | 17 of 17 caught. At first 4 were missed, all in recovery; the tests for them were added |
| Upgrade of an existing Phase 2 database | Pass, with the Compose migration job |
| Metrics from outside | Not reachable; the API's public port answers 404 |
| Secrets in Git history or container logs | None found |
| npm advisories and signatures | 0 known vulnerabilities; signatures verified |

One integration run failed because the laptop went to sleep for 13 minutes during a test. The run after it passed.

### Problems the tests found, now fixed

- A success that came just after the shutdown limit was thrown away. For a payment this would have forced a needless review.
- Shortening an error message could split a character, and PostgreSQL then refused the whole result.
- After a slow claim or failed heartbeats, a worker waited too long before its next heartbeat and lost healthy tasks. The crash test showed this in 5 of 32 runs under load. It passed 24 of 24 after two changes: earlier heartbeats, and a test lease of 3 s instead of 1 s.

### Limits

- The run list has no filters yet.
- Problems found by reconciliation are logged and counted. Alerts arrive in Phase 6, and repair is manual.
- A forward jump of the database clock ends leases early. This happened once, after the laptop had slept. Work is then repeated and the old results are rejected, so nothing is corrupted, but an uncertain `NON_IDEMPOTENT` task goes to review. Database servers need a steadily synchronized clock.
- The handlers are demonstrations without external effects. The provider that proves deduplication arrives in slice 4.3.
- A run cannot be cancelled yet, and its deadline is stored but not enforced. (Cancel was added in slice 4.2.)

**Phase 3 gate: approved.** The notes above describe the state at that gate.

## Phase 4 progress

| Slice | State |
|---|---|
| 4.1 Retry classification, backoff, exhaustion, skipping | Done; F11 and F12 are tested |
| 4.2 Cancel | Done; F13 is tested |
| 4.3 Demo provider and `REVIEW_REQUIRED` | Done; F14 and F15 are tested |
| 4.4 Pause and resume | Done |
| 4.5 Rerun, also from the failed tasks | Done |
| 4.6 Concurrency limits, fairness, backpressure | Done |
| 4.7 Schedules, clock changes, misfires, overlap | Done; F16 and F17 are tested |
| 4.8 Run timeout | Done; F21 is tested |
| 4.9 List of failed tasks | Done |

### Slice 4.1, 2026-12-27

The behaviour was already built in Phase 3, so this slice added the missing proof and changed no engine code.

- **F11:** the only scheduler gets `SIGKILL` while retries wait. They stay stored and overdue, and a new scheduler releases each one once. Uses real processes.
- **F12:** two tasks use up their attempts with a real worker and scheduler. Everything below them is skipped once, while another branch is still running and then finishes.
- Failure codes and `Retry-After` are followed from the handler to the stored due time, including the 15-minute limit.
- Of 5 deliberate mistakes, the new tests caught 4. The fifth, releasing retries too early, is caught by the existing scheduler tests.

Checks: 92 unit, 7 contract and 266 integration tests; all pass, none skipped.

### Slice 4.2, 2026-12-27

- `POST /runs/:id/cancel` gives up everything that has not started, in one transaction, and asks running tasks to stop. Repeating it changes nothing. A run that succeeded or failed answers 409.
- **F13:** each order of cancel against claim and completion is forced by queueing both calls behind the tenant's lock. A further test cancels 24 runs while 4 workers claim, retry and complete.
- The SQL and domain tables now also agree about cancelling.
- 6 of 6 deliberate mistakes were caught.
- Found and fixed: a handler stopped by a cancel would have been stored as an unexpected failure, and a cancel without a body was refused.

Checks: 92 unit, 7 contract and 302 integration tests; all pass, none skipped. The first full run failed: the readiness check still accepted a database without the new migration. That is fixed.

**Limits:** a worker notices a cancel at its next heartbeat, so after up to about 10 s. Effects that already happened are not undone. If a task succeeds after the cancel, its result is discarded, so the task shows `CANCELLED` although its effect happened.

### Slice 4.3, 2026-12-27

- A durable demo provider in its own schema, reached over its own connections and committed separately from the engine. `notify` recognizes Relay's key. `charge` does not, so a repeat would charge twice.
- `demo.notify` and `demo.charge` got a version 2 that uses it. Version 1 is unchanged, because released versions never change.
- **F14 and F15:** a real worker gets `SIGKILL` after the effect has happened and before Relay can record it. The notification is repeated with the same key and happens once. The charge is not repeated: the task fails with `REVIEW_REQUIRED`.
- The same holds when the worker survives and only the provider's answer is lost. A charge that certainly did not happen is retried.
- 4 of 4 deliberate mistakes were caught.

Checks: 94 unit, 7 contract and 311 integration tests; all pass, none skipped.

**Limits:** the provider is a stand-in on the same database server, so it proves the engine's behaviour, not that of a real provider. It remembers keys forever, while real ones forget them after some time. Its rows are not cleaned up until retention arrives in Phase 6. A person who reviews a charge has to look it up in the database; there is no screen or route for it.

### Slice 4.4, 2026-12-27

- `POST /runs/:id/pause` stops new claims in one transaction. Running attempts go on, and whatever they make ready stays hidden until `/resume`. Repeating either changes nothing. A run that is ending or has ended answers 409.
- **"Pause prevents claims"** from the Phase 4 gate: both orders of pause against claim and completion are forced behind the tenant's lock. A further test pauses and resumes 16 runs while 4 workers claim, retry and complete. No task started during a pause, and every run finished.
- The parity test now covers every run event; none is left as planned.
- The console shows a pause, and no longer says that a paused task waits for a worker. Its buttons come in slice 5.4.
- 6 of 6 deliberate mistakes were caught.

Checks: 109 unit, 8 contract, 347 integration and 10 browser tests; all pass, none skipped. The migration ran on an existing local database, where pause and resume then worked.

**Limits:** a pause does not stop running attempts, so a long one continues until it ends or times out. Paused time counts toward the run's deadline, which is not enforced until slice 4.8. A paused run also counts toward the tenant's limit of open runs.

### Slice 4.5, 2026-12-27

- `POST /runs/:id/rerun` repeats a run that has ended, as a new run with the same version and input. `FULL` runs everything again. `FROM_FAILED` keeps the outputs of the tasks that succeeded and runs the rest. The earlier run does not change. It needs an `Idempotency-Key`; 20 simultaneous requests create one run.
- Tasks whose effect may have happened must be named in `acknowledge`, and the audit log records who named which. The API and the database both refuse a rerun without this.
- **Wider than the specification,** which asks this only for `REVIEW_REQUIRED`: it also covers `IDEMPOTENT` tasks, because a new run has a new provider key, and tasks whose success was discarded by a cancel. All attempts count, not only the last. See the [design](low-level-design.md).
- The console shows which run a rerun continues and which tasks it kept. The button comes in slice 5.4.
- 8 of 8 deliberate mistakes were caught.
- The previous version's API and worker pass 106 of their own integration tests on the new schema. The migration keeps existing runs, and one of them was then rerun.
- Found and fixed: a task whose handler never started was stored as if its effect might have happened.

Checks: 110 unit, 8 contract, 366 integration and 11 browser tests; all pass, none skipped.

**Limits:** a rerun cannot change the version or input. Relay records that a person says they checked the provider; it cannot check this itself. `FULL` repeats the effects of tasks that succeeded without asking. Kept outputs are copied, so they use storage twice. The migration checks all existing rows while it holds a lock on the run and task tables; this has not been measured on large tables.

### Slice 4.6, 2026-12-28

- **Per run:** a workflow may set `maxActiveTasks`. **Per task type:** a tenant's owner may limit a type over all runs, with `PUT /limits/task-types/:type`. `GET /limits` shows limits and current use.
- **"Noisy neighbor bounded"** from the Phase 4 gate: a tenant with 300 ready tasks delays each of 5 others by one round of turns at most. A tenant whose work is held back by a limit no longer stands in front of others.
- **Storage:** each tenant may store 5 GiB. Above that, new runs and larger definitions get 409 `STORAGE_LIMIT_REACHED`. The result of accepted work is always stored.
- **Whole system:** with 100,000 ready tasks, new runs get 503 until workers catch up.
- The reconciler also reports tasks that are held back for no reason. The console says when a task waits for a place in its run.
- 11 of 11 deliberate mistakes were caught. At first 2 were missed, because two tests were too easy; both are stricter now.
- The previous version passes 137 of its own integration tests on the new schema. The migration counted the data that a database already held correctly.
- Found and fixed: saving a smaller definition failed with 500.

| Load check, 50 runs/s for 15 s, two runs each, alternating | Before | After |
|---|---|---|
| 1 tenant: tasks/s | 163, 173 | 190, 197 |
| 1 tenant: refused with 503 | 9, 27 | 0, 0 |
| 1 tenant: dispatch p95, ms | 5,993, 6,471 | 3,477, 2,785 |
| 50 tenants: tasks/s | 249, 248 | 249, 247 |
| 50 tenants: mean claim, ms | 2.4, 2.9 | 3.7, 2.5 |
| Write-ahead log per heartbeat, bytes | 436 | 527 |

These are slower than the [Phase 3 numbers](performance/phase-3-load.md) for both versions. The reason was not investigated, so only the comparison means something. An earlier single run of the new version was worse than these (154 tasks/s and 36 refused with 1 tenant), which shows how much one run varies.

Checks: 111 unit, 8 contract, 385 integration and 12 browser tests; all pass, none skipped.

**Limits:** Relay does not interrupt running tasks, so long tasks of one tenant can fill every worker if its limit is not below the total number of slots. The limit of the whole system is approximate, although the specification asks for atomic limits: an exact count would make every tenant wait for one row. The storage limit can be passed by a run and a definition stored at the same moment. A tenant that reaches it can only make drafts smaller until retention arrives in Phase 6. Tenant and system limits other than those per task type can only be changed in the database. The new indexes are built while the task table is locked.

**Conflict found:** [product.md](product.md) says that admins manage limits, but [ADR 0005](adr/0005-tenancy-auth-rls.md) gives them to owners. The ADR ranks higher, so only owners can change them.

### Slice 4.7, 2026-12-28

- **Schedules** start runs at the times of a cron expression in a time zone. Admins and owners create, replace, enable, disable and delete them with `/schedules`; viewers can read them. `GET /schedules/:id/firings` shows what happened at each time, also why a run was not started.
- **"2 schedulers one firing"** from the Phase 4 gate: four schedulers that all saw the same 20 due schedules started 20 runs (F16).
- **Downtime (F17):** `FIRE_ONCE` starts one run for the latest missed time, `SKIP` starts none. **Overlap:** `SKIP` or `ALLOW`. **Limits:** up to 10 firings of a schedule wait for room; further ones are skipped, logged as errors and counted.
- **Clock changes** are tested in Berlin, New York, Lord Howe Island (half an hour), Beirut (at midnight), Samoa (a missing day) and Newfoundland, and by comparing random expressions with a check of every minute.
- **No new package.** The dependency plan named `cron-parser`, but it does not follow the approved rules for clock changes ([dependencies](dependencies.md)).
- 20 of 20 deliberate mistakes were caught. At first 2 were missed: a slower scheduler with an older plan could have moved a schedule back, and a time zone that changes just after midnight was not tested. The code was right in both cases; the tests now prove it.
- The previous version passes 115 of its own integration tests on the new schema.

Checks: 122 unit, 8 contract, 416 integration and 12 browser tests; all pass, none skipped.

**Limits:** a schedule starts up to about 2 s late, because the scheduler looks every 2 s. How many schedules can fire at the same minute was not measured. A schedule for every few minutes pauses while a local hour repeats in autumn; `UTC` avoids that. A scheduled run belongs to the system, so it goes on after its creator leaves the tenant. API tokens cannot manage schedules. The console cannot show or change them until slice 5.4. The list of firings grows until retention arrives in Phase 6. Inputs of schedules do not count toward the storage limit, but a tenant can have only 100 schedules.

### Slice 4.8, 2026-12-28

- **Run timeout:** the scheduler cancels every run that passes its deadline, with the reason `RUN_TIMEOUT` and an audit entry of the system. Workflows could already set `runTimeoutMs`, but nothing enforced it. The default is 24 hours.
- It uses the cancel path, so nothing further starts, running tasks are asked to stop, and a rerun can continue the run.
- F21 passes: four schedulers that all saw the same 15 overdue runs cancelled each once. If the last result comes first, the run succeeds; if the timeout comes first, the result is discarded. A lost worker's task is not tried again.
- People can no longer write `RUN_TIMEOUT` as their own reason for a cancel. The console explains the reason in words.
- 10 of 10 deliberate mistakes were caught.
- The previous version passes 146 of its own integration tests on the new schema.

Checks: 122 unit, 8 contract, 431 integration and 13 browser tests; all pass, none skipped.

**When upgrading:** open runs that are already past their deadline are cancelled by the first sweeps, up to 100 for each pass of 2 s. This includes paused runs.

**Limits:** a timeout comes up to about 2 s late, and a worker notices it at its next heartbeat, so after up to about 10 s more. Effects that already happened are not undone. The deadline of a run that has started cannot be extended.

### Slice 4.9, 2026-12-28

- `GET /failed-tasks` lists the tasks of all runs in a tenant that failed for good, the latest first, with the reason, the attempts and the run. Everyone who can see runs can see it. The console has a page for it, which warns when an effect may have happened.
- A new index holds only failed tasks. With 300,000 tasks in one tenant, 6,000 of them failed, one page took 2.0 ms (median of 30) with it and 16.7 ms without.
- 5 of 5 deliberate mistakes were caught.
- The previous version passes 168 of its own integration tests on the new schema.

Checks: 122 unit, 8 contract, 435 integration and 14 browser tests; all pass, none skipped.

**Limits:** the list is a history, not a to-do list. A task stays in it after a successful rerun, and nobody can mark one as handled. It has no filters. A cancelled task whose effect may have happened is not in it; the rerun of its run still asks for a check.

### Phase 4 gate, 2026-12-28

| Gate requirement | Result |
|---|---|
| Two schedulers, one firing | Pass; four schedulers that all saw the same 20 due schedules started 20 runs (F16) |
| Cancel against claim and finish has one clear order | Pass; both orders are forced, and 24 runs are cancelled while 4 workers work (F13) |
| A retry survives a crash | Pass; the only scheduler gets `SIGKILL` and a new one releases each retry once (F11) |
| A pause prevents claims | Pass; also while many workers claim |
| Exhausted failures skip what depends on them | Pass; other branches go on (F12) |
| A noisy neighbour is bounded | Pass; 300 ready tasks of one tenant delay each of 5 others by one turn at most. F18's dispatch target under load is a Phase 8 measurement |
| A crash after the provider's effect, before the commit, is deduplicated | Pass with the demo provider, for `notify` (F14). An uncertain `charge` is never repeated (F15) |
| The risk of non-idempotent tasks is documented | [README](../README.md) and [ADR 0003](adr/0003-leases-fencing-at-least-once.md) |

CI passed on commit `51e6419`, from a clean checkout: checks, integration, browser tests, the full stack and the supply-chain scans. On the laptop, the browser tests passed before a last change to one spacing rule and one sentence; they could not be repeated there because it went to sleep with its lid closed.

**Phase 4 gate: approved** by the owner on 2026-12-29.

**Still open, by design:** a person who reviews an uncertain effect checks the provider without help from Relay. Schedules, controls and limits have no console pages until slice 5.4. Nothing is deleted yet; retention is Phase 6.

### Decision

The specification asks for a "dead-task view" that no slice contained. It is slice 4.9.

## Phase 5 progress

### Slice 5.1, 2026-12-27

- A Next.js console: sign-in and sign-out, workspaces, a run list, and a read-only page per run. The page asks for news every 2 s and stops when the run has finished.
- The timeline has one row per task and one bar per attempt, built only from the stored events. A lost attempt stays visible next to the one that replaced it. The same facts are in a table.
- The console's server forwards `/api` and `/auth`, so the browser sees one origin. It decides nothing about access. Its types are generated from the API's document, and a contract test fails when they are out of date.
- Pages carry a strict content security policy with a new nonce each time.
- Runs now include `workflowName`. A failed sign-in leads people back to the sign-in page; programs still get Problem Details.

| Acceptance | Result |
|---|---|
| A viewer can follow a recovered run | Pass; in a real browser, without a reload, while a real worker gets `SIGKILL` |
| Another tenant is denied | Pass; the API answers 404 and the page shows nothing of the run |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | 109, 8, 312 and 9; all pass, none skipped |
| Deliberate mistakes in the console | 6 of 6 caught by the browser tests |
| Sign-in through a real Keycloak, through the console | Pass, with `npm run test:sign-in` |
| Console image | No fixable high or critical findings; the image optimizer and its LGPL libraries are absent; 156 MB of memory used |
| npm advisories | 0 known vulnerabilities |

Found and fixed: with a wrong API address the console's server kept running without answering; now it stops with a message. It also tried to write a cache to its read-only disk.

`npm run demo:seed` now gives a development user a workspace with example runs. Without it, a new user sees an empty console, because workspaces can only be created through the API. Slice 5.4 adds this to the console.

One integration run had 4 failures in timing tests while the laptop slept for most of it. The full run after it passed.

**Limits:** the console cannot change anything except the session. The run list has no filters. Task outputs are not shown. Someone who follows a link while signed out lands on the workspaces page after signing in. The browser tests use Chromium only, and a full accessibility review is slice 5.5.

**Conflict found:** the R1 demo asked to show the rejected stale result in the timeline, but the specification says that stale results never change history. The specification wins; the [backlog](backlog.md) says what the page does instead.

**R1: approved** by the owner on 2026-12-27, including the added type packages and [ADR 0010](adr/0010-console-as-same-origin-proxy.md)'s design.

### Slice 5.2, 2026-12-29

- **Workflows** has its own list, where an editor can create one. Its page shows the graph, the tasks and the settings of a published version, and every earlier version.
- **The editor** changes a draft through a form, with the graph next to it, or as JSON. It works on the JSON itself, so fields that it does not know stay. A draft that a form could not show in full opens as JSON only.
- **Check** and **Publish** save first. Each problem names its task and leads to it.
- **The start form** is made from the workflow's input schema. Without one, the input is written as JSON.
- **The run page** also shows the graph, with the live state of each task.
- The API got two read-only routes for this: the versions of a workflow, and the task types that a definition may use. No migration was needed.

| Risk | What happens | Tested by |
|---|---|---|
| Two people edit one draft | The second save is refused. The page keeps both and asks which one stays | Browser test with two editors |
| The answer to a save is lost | Saving again recognizes the earlier save, so there is no false conflict | Browser test that drops the answer |
| The answer to a start is lost | The same input keeps its idempotency key, so pressing Start again leads to the same run | Browser test that drops the answer |
| Text that is not valid JSON yet | It stays with its task and blocks saving, but is not lost when another task is opened | Browser test |
| Another tenant, or a viewer | The API refuses. The pages show nothing of the workflow, or no buttons | API and browser tests |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | 142, 8, 439 and 21; all pass, none skipped |
| Deliberate mistakes in the new code | 14 of 15 caught. The other one changed nothing, because the condition it removed was never needed; that condition is gone now |

**Decision:** `@xyflow/react` was approved "if needed" and is not needed, so there is no new dependency ([dependencies](dependencies.md)). Connections are chosen from a list, which also works with a keyboard.

**Limits:** the browser's back button leaves the editor without asking about unsaved changes; links, reloading and closing the tab do ask. A task's input is written as JSON. There is no comparison of two versions, and a workflow cannot be renamed or deleted, because the API has no route for it. A full accessibility review is slice 5.5.

One browser run stopped because the laptop went to sleep in the middle of it. It passed when repeated.

### Slice 5.3, 2026-12-29

- **The API** can stream the events of a run. A client says which event it saw last, and gets everything after it, then each new event within about a second.
- **The run page** listens to this stream instead of asking every 2 s. While a run is quiet, the page sends no request at all. Its clock counts on by itself.
- **Without a stream**, for example because someone has too many open, the page asks every 2 s as before. A hidden page closes its stream and catches up when it is shown again.
- No migration and no new dependency. The design is in [live events](low-level-design.md#live-events).

| Acceptance | Result |
|---|---|
| F20: after a lost connection, a client continues without a gap or a repeat | Pass; 12 connections lost while a run was working, and every event arrived once, in order |
| A client that takes nothing does not slow down the others | Pass; another client got all 4,001 events of about 4 kB, and the slow one was dropped |
| A stream ends when the access ends | Pass; for a removed member, an ended session and a revoked token |
| Limits hold when many connect at once, and places are given back | Pass; also when a client leaves before the answer |
| The console's server does not hold events back ([ADR 0010](adr/0010-console-as-same-origin-proxy.md)) | Pass; in a real browser. Leaving the page also ends the stream at the API |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 150 unit, 8 contract, 452 integration and 25 browser tests, none skipped |
| Deliberate mistakes in the new code | 17 of 17 caught. One was missed at first: reading on for a client that takes nothing. The test now also checks the memory held for that client |

**Decision:** ADR 0006 allows 256 buffered events per client. Relay keeps no queue of its own: a client that is behind is read for later, from PostgreSQL. So the limit holds, and catching up needs no separate path.

**Limits:** someone whose access ended may receive events for up to 60 s more, as ADR 0006 accepts. The lists of runs and failed tasks still ask every 5 s. The load of 100 streams on the database is not measured yet; that belongs to Phase 8.

### Slice 5.4, 2026-12-29

The console can now change everything that the API offers to people:

- **Runs:** pause, resume, cancel with a reason, continue in a new run, or run everything again. If the effect of a task is unclear, the dialog lists the task, and an admin or owner must confirm that they checked it.
- **Schedules:** a list, a page with what happened at each time, and a form that uses the input schema of the workflow.
- **Access:** members and their roles, and API tokens. A token's secret is shown once.
- **Limits:** current use, and limits by task type.
- **Audit log:** in words, with names.
- **Workspaces:** creating one, and the user ID that somebody needs to join another.

No migration and no new dependency.

**Found and fixed in the API:** [ADR 0005](adr/0005-tenancy-auth-rls.md) lets only admins and owners resolve an unclear effect, but since slice 4.5 editors and tokens with `run:write` could do it too. They now get 403. A program that acknowledged effects with a token must leave this to a person.

**Added to the API:** the audit log also gives the name of whoever acted, if they are still a member.

| Acceptance | Result |
|---|---|
| A lost answer does not make somebody rerun, schedule or grant something twice | Pass: a rerun keeps its key, also when its dialog was closed; a schedule recognizes its own change; a token whose secret was lost can be revoked |
| Nobody overwrites the schedule of another without a choice | Pass |
| Every page follows the role table, and shows nothing to a stranger | Pass; a unit test also compares the console's roles with the permissions of the API |
| Destructive changes need a second step | Pass, with the browser's own dialog; Escape changes nothing and returns the focus |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 160 unit, 8 contract, 454 integration and 32 browser tests, none skipped |
| Deliberate mistakes in the new code | 17 of 17 caught. Two were missed at first, because the browser tests looked too early or used only Escape; both tests are stronger now |

**Limits:** creating a workspace has no protection against doing it twice after a lost answer; the page shows the list and says to look first. A schedule's form lists the newest 100 workflows; others start from their own page. Members have no invitations by email.

**Conflict found:** the [specification](specification.md) also asks the console for a *run search* and the *status of workers*, which no slice contained. The owner decided on 2026-12-29 to add slice 5.6 for them.

### Slice 5.6, 2026-12-29

- **Run search:** the list of runs can be limited to a status, a workflow and a range of days. The search is in the address of the page, so it can be shared, and the Back button works. A run can also be opened by its ID.
- **Workers:** a new page shows which task types of this workspace wait or run, how many workers can run each, and every worker of the last hour with its state. It answers "why does my task not start?".
- Migration 0018 adds two indexes, a table and a function. No new dependency. The design is in [run search](low-level-design.md#run-search) and [worker status](low-level-design.md#worker-status).

| Risk | What happens | Tested by |
|---|---|---|
| A search over a long history is slow | Two indexes. 1.6 to 2.5 ms for every search tried on 200,012 runs | Measurement, see the design |
| Reports disturb the work | The work never waits for one. If they fail or hang, tasks still run | Integration tests with failing and with hanging reports |
| A worker is killed and still looks alive | It is shown as silent after 30 s, and never as running again unless it reports | Integration and browser tests |
| A workspace learns about the load of another | Only its own tasks are counted | Integration test |
| The table grows with every start | Each start removes up to 100 rows older than a day | Integration test |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 163 unit, 8 contract, 472 integration and 36 browser tests, none skipped |
| Deliberate mistakes in the new code | 21 of 22 caught. The other one removed the tenant from one condition, and row-level security still filtered the same rows |

**Found and fixed:** the readiness check still asked for migration 0017, so an API could have called itself ready on a database without the new table. An existing test caught it. The form for a search also cleared a day while its year was being typed. In one full integration run, Docker needed more than 30 s to start one test database, so the tests in that file did not run; the full run after it passed.

**Upgrade:** the migration creates the indexes in the normal way, which blocks writes to `workflow_runs` while they are built. That is fine now; for a large production table, Phase 7 must decide how to build them. The previous application version works on the new schema: 453 of its 454 integration tests pass on it, and the other one only expects 0017 to be the newest migration.

**Limits:** no search in inputs or errors. The workflow filter lists the newest 100; the page of an older workflow leads to its runs. A list of matches has no total. A worker that was killed looks alive for up to 30 s. The page does not say when a limit, not a missing worker, holds a task back; the limits page does.

### Slice 5.5, 2026-12-29

- **Keyboard and screen readers:** every page has its own title, a link past the menu, and named tables. After a link, the focus is on the content of the new page. Tables wider than the screen can be scrolled with the keyboard. The result of a search and a lost connection are read out once, not at every refresh.
- **Eyes and fingers:** the edges of inputs and buttons now have a contrast of at least 3:1 (before: 1.7:1), and everything that can be pressed is at least 24 pixels high.
- **Phones:** no page is wider than a screen of 320 pixels. Only tables and graphs scroll sideways.
- **Errors:** the console tells apart being offline, a server that does not answer, too many requests, a wrong address, and a page that does not exist or is not allowed. It tries again as soon as the connection is back.
- **Signing in** leads to the page that somebody wanted, with its search.
- No migration, no new dependency, no change to the API.

| Risk | What happens | Tested by |
|---|---|---|
| A link to the sign-in page leads to another website afterwards | Only pages of a workspace on the same website are accepted | Unit tests, also with random addresses, and a browser test |
| A page changes later and gets worse again | A test opens each page in light colours, dark colours and at 320 pixels. It measures names, headings, contrast, sizes and width | Browser test on 20 views |
| A screen reader is interrupted every few seconds | A message is only written when its words change | Browser test that records every message |
| Something works only with a mouse | One test creates, publishes and starts a workflow with the keyboard alone, and checks that the focus is visible at every stop | Browser test |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 168 unit, 8 contract, 472 integration and 49 browser tests, none skipped |
| Deliberate mistakes in the new code | 16 of 17 caught. The other one changed nothing, because the browser reads the address in the same way afterwards |

**Decision:** the checks are our own and follow WCAG 2.2, level AA, in the points listed above. They are not a full audit, and Relay does not claim to conform. The usual tool, `axe-core`, would be a new dependency and needs the owner's approval.

Three full browser runs failed before the last one passed, each because of a test and not the console. Two older tests found a message twice, because it now also exists for screen readers; one of them then left the API switched off, so 13 later tests failed too. The new keyboard test pressed Tab before the focus had moved to a new task. All three are fixed. The keyboard test then passed 13 times in a row, 12 of them three at a time.

**Limits:** nobody has tried the console with a real screen reader yet. Tests use Chromium only. While a change is being saved, its button is disabled and loses the focus. The browser's Back button still leaves the editor without asking about unsaved changes.

### Phase 5 gate, 2026-12-29

| Gate requirement | Result |
|---|---|
| A user creates, publishes and executes a workflow | Pass, with the mouse and with the keyboard alone |
| Monitors it live | Pass; events arrive through the stream, without asking |
| Reconnects | Pass; after the API was gone, after the page was hidden, and after being offline. F20: 12 lost connections without a gap or a repeat |
| Reruns and cancels | Pass; also when the first answer is lost |
| Sees failures and attempts | Pass; a killed worker, a list of failed tasks, and every attempt as a bar and in a table |
| A viewer cannot change anything | Pass; the API refuses by role, and the pages offer no buttons |
| Another tenant is denied | Pass; on every page of the console, in the API and in the database |
| Loading, errors, keyboard and mobile are checked | Pass; see slice 5.5 |
| No pretend metrics | Every number on a page comes from the API |

CI passed on commit `9549a43`, from a clean checkout: checks, integration, browser tests, the full stack and the supply-chain scans.

Two older checks were repeated before the decision, because the code they cover had changed:

- **Sign-in through a real Keycloak:** pass, with `npm run test:sign-in`. A one-off check in a real browser also opened a page while signed out, signed in at Keycloak, and landed on that page.
- **Load check:** pass; no run was lost or repeated, and every counter agrees. With 1 tenant, the first run reached only 138 tasks/s. To find out why, three versions ran in turns at 50 runs/s for 15 s:

| 1 tenant, tasks/s | First run | Second run |
|---|---|---|
| Slice 5.5 (`9549a43`) | 208 | 251 |
| Slice 5.4 (`ba2a971`), before run search and worker reports | 240 | 152 |
| Phase 4 (`ef32215`) | 222 | 237 |

One version varies more than the versions differ, so there is no sign of a slowdown. Two runs each are too few to exclude a small one. With 50 tenants, the current version did 248 tasks/s.

**Phase 5 gate: approved** by the owner on 2026-12-29.

## Phase 6 progress

The [backlog](backlog.md) splits the phase into five slices.

### Slice 6.1, 2026-12-30

- **Limits per address:** 6,000 requests and 60 sign-in requests per minute, before the database is asked. A refusal is 429 with `Retry-After`; a browser that signs in sees a page that explains it.
- **An address that cannot be invented:** the console replaces what the visitor claims with the address that is connected, and the API believes only the proxies it was told about. See [ADR 0011](adr/0011-request-limits-per-address.md), which is **proposed** and needs the owner's review at the gate.
- **Smaller openings:** the console holds at most 1.3 MB of a request instead of 10 MB and stops waiting for a slow one. API answers carry a policy that lets nothing run, and HSTS where HTTPS is used. In the local stack the console can no longer reach the database.
- **Dependency:** `@fastify/rate-limit` 11.3.1, from the approved list. `@fastify/helmet` and `@fastify/cors` turned out not to be needed.

| Risk | Control | Proof |
|---|---|---|
| An invented address avoids the limit | Only configured proxies are believed | Contract tests, and a test through the built console. Before the change, the console passed an invented address on unchanged |
| A wrong setting blocks everybody together | A warning in the log; ranges that are too large are refused at the start | Contract and unit tests |
| A flood fills the log | One line per address and minute; the rest is a number in the metrics | Contract test with 50 refused requests |
| The console cuts a large request and the API accepts the rest | The console's limit is above the API's by more than one piece | Test with and without an announced length |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 169 unit, 17 contract, 473 integration and 52 browser tests, none skipped. The last integration test was added after the full run of 472 and ran with its own file |
| Deliberate mistakes in the new code | 17 of 17 caught |
| Running local stack | 62 sign-in requests with invented addresses: the last 2 were refused. The console cannot find the database |
| Secret and dependency scans | Clean; 0 known vulnerabilities |
| Load check | Pass; no run was lost or repeated, and every counter agrees |
| Cost of the limits | About 0.01 ms per request, measured on a route that does nothing else |

**One stall, explained later:** in the first short load check, starts with 50 tenants took up to 9.5 s. The laptop's log shows that its lid was closed 3 s after that check began, so it was going to sleep. In 9 more runs, one reached a p95 of 860 ms while the laptop was waking up; the other eight had 12 to 38 ms, and `main` had 11 to 28 ms in 9 runs.

**Found and fixed:** in the first start of the new local stack, Docker gave the API the address meant for the console, which then could not start. Both addresses are now fixed.

**Limits:** each API process counts for itself, and many addresses together can still flood Relay. In the local stack all visitors share one address, because Docker hides them. The console limits the size and time of a request, but not the number of its own pages. A slow request to the console can last about 30 s, because Node looks that often. The console trusts no proxy in front of it, so Phase 7 must change that together with TLS.

### Slice 6.2, 2026-12-30

- **What goes:** runs 30 days after they ended with everything that belongs to them, the history of schedules after 30 days, audit events after 365 days, and idempotency keys and sessions as soon as they expire. Both times can be set. See [retention](low-level-design.md#9-retention).
- **What stays:** open runs however old they are, drafts, published versions, and the outputs that a rerun has taken over.
- **What it leaves behind:** each step writes an audit entry with the IDs of the removed runs. The console shows it as "Remove old runs", done by Relay.
- **Storage:** a workspace that is full can start runs again once old ones are gone.

| Risk | Control | Proof |
|---|---|---|
| Something is removed too early | The database checks each age itself, and refuses less than one day for runs and 30 days for audit events | Tests with 29 and 31 days, and with a wrong list of runs |
| Removing gets slower as the history grows | Three references had no matching index. Now all have one, at the cost of one more index entry per task and per start | A test looks for references without an index. Query plans with 200,000 tasks use an index in every step |
| Claims wait while runs are removed | At most 50 tasks per step, unless one run has more, and a pause between steps | Measured below |
| Deadlock with a start that uses an old key again | The same lock order as a start; keys in use are skipped | Both orders, and a key that is held |
| Two schedulers remove the same runs | The second one finds nothing | Test with two at the same time, while other work goes on |

| Time for one step, with the tenant locked for most of it | ms |
|---|---|
| 20 runs of 5 tasks, in a history of 200,000 tasks | 24 to 137 |
| 1 run of 100 tasks and 450 edges | 7 to 21 |
| 1 run of 100 tasks with 250 kB of output each, which compresses well | 17 to 34 |

The first row was measured with steps of 100 tasks. They are half as large now.

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 170 unit, 17 contract, 490 integration and 52 browser tests, none skipped |
| Deliberate mistakes in the new code | 20 of 20 caught. At first 3 were missed: one check was there twice and is gone, and two tests were missing |
| Load check, 50 tenants, 2 runs each | No slowdown: 246 and 247 tasks/s with and without the change. 40 instead of 37 KB of write-ahead log per run |
| Previous version on the new schema | 472 of 473 integration tests pass. The other one only expects 0018 to be the newest migration |
| Local stack | Upgraded with its data. All 24 runs, none older than 3 days, are still there; 24 expired keys and 15 expired sessions were removed |

**Lesson:** one run of the previous version's tests failed in 7 places, because the laptop had just woken up and the database's clock jumped. Long checks now run while the laptop is kept awake.

**Upgrade:** the migration builds five indexes and checks three references in the normal way, which blocks writes meanwhile. For a large production database, Phase 7 must decide how to do this. The first scheduler of the new version starts to remove old runs at once, so anyone who wants to keep them longer must set `RETENTION_RUN_DAYS` before the upgrade.

**Limits:** old runs disappear without being exported anywhere. A failed task that nobody reviewed goes with its run after 30 days. Audit events are not archived. The notes of the demo provider are never removed. PostgreSQL uses the freed space again, but does not make its files smaller.

### Slice 6.3, 2026-12-30

- **One trace per run:** the request or schedule that starts a run is stored with it, and every attempt continues from there, on any worker and after any time. See [tracing](low-level-design.md#10-tracing).
- **Lost workers are visible:** a killed worker cannot report its attempt, so the scheduler adds it when it recovers the attempt.
- **Logs:** the lines about a request, an attempt, a recovery and a schedule all carry `traceId`.
- **Nothing depends on it:** without `TRACES_ENDPOINT`, nothing is sent. With a collector that is away, runs go on and the loss is counted.
- **Dependencies, for the owner's review at the gate:** instead of the approved `@opentelemetry/sdk-node` (68 packages), Relay uses the approved exporter and two of its parts by name, `sdk-trace` and `resources` (10 packages). [ADR 0012](adr/0012-tracing-through-stored-context.md) is **proposed**.

| Risk | Control | Proof |
|---|---|---|
| The collector is away, hangs or refuses | Sent in the background, with limits for memory and time | Real programs finish a run and stop with code 0 in all three cases |
| Traces carry content or secrets | Only IDs, names and codes are recorded | A planted input, output and token are searched in everything the collector received |
| A caller chooses the trace | `traceparent` from outside is ignored, and the database checks what is stored | A made-up header, and five invalid contexts |
| A claim misses the trace of a run that was just committed | The context is read in a second statement | Test with a claim that waits for exactly that commit |
| The last traces delay a shutdown | A tenth of the shutdown time, at most 1 s | Unit test with a collector that never answers |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 178 unit, 17 contract, 502 integration and 52 browser tests, none skipped |
| Deliberate mistakes in the new code | 26 of 27 caught. The other one removed a check that the library also makes, so our copy is gone |
| Previous version on the new schema | 489 of 490 integration tests pass. The other one only expects 0019 to be the newest migration |
| Load check, 50 tenants, 3 runs each | No slowdown: a claim takes 2.6 to 3.6 ms before, 2.4 to 2.9 ms now, and 2.6 to 3.2 ms when every trace is sent. 40 KB of write-ahead log per run in all cases |
| Size of a trace | About 830 bytes per span as sent, and 6 spans for a run of 5 tasks |
| Secret and dependency scans | Clean; 0 known vulnerabilities |
| Local stack | Upgraded with its data; all 24 runs are still there |

**One failure, explained:** the first run of the previous version's tests also failed in a rerun test, with a 503 for "busy", while a scan ran beside it. That file then passed 3 times, and the whole suite passed there when nothing else was running.

**Limits:** no real collector or trace viewer has been tried yet, only a stand-in that reads the same protocol; slice 6.4 brings them. Database statements have no spans. The console's own server is not traced. Attempts of runs that were started before the upgrade each have a trace of their own. The start of a lost attempt comes from the database's clock, so it can seem to begin slightly before its request. Spans that wait in memory are lost if a process is killed.

### Slice 6.4, 2026-12-30

- **New numbers:** how much waits, how long the oldest task that could run has waited, how long tasks waited before they started, how late the scheduler is, and how often the API fails. See [metrics and alerts](low-level-design.md#11-metrics-and-alerts).
- **Monitoring stack:** `npm run dev:up:monitoring` adds Prometheus, Grafana, Tempo and a collector to the local stack. Without it, nothing changes.
- **Alerts:** 13, each with a test in which it fires, ends and stays quiet. `npm run test:alerts` breaks the real local stack in two ways.

| Gate requirement | Result |
|---|---|
| An injected failure raises its alert | Scheduler paused: `RelayServiceDown` after 77 s. Database paused: `RelaySchedulerStuck` after 60 s. No other alert fired |
| The alert ends after the repair | After 9 s in both cases |
| The stack stays within 768 MB | The limits add up to 768 MB, and a test checks that. In normal use the four programs took 237 MB. None was killed in a flood of traces |

| Risk | Control | Proof |
|---|---|---|
| A workspace at its own limit wakes people | Such tasks do not count as waiting | Tests for the limits of workspace, run and task type, and for a paused run |
| Measuring slows down a long queue | One index step per workspace and task type | About 15 blocks are read for 100 and for 3,000 waiting tasks |
| Old numbers look good after a failure | They are missing instead | Test with a failing database call |
| A chart or an alert uses a name that does not exist | Every name is compared with what the three real programs offer | Test; it also covers the design document |
| A flood of traces ends the monitoring | Limits for the collector's queue and for Tempo's intake | Flooded for 45 s; more is refused with 503 |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 178 unit, 17 contract, 516 integration and 52 browser tests, none skipped |
| Deliberate mistakes in the new code | 21 of 21 caught. Three were missed at first and led to better tests |
| Previous version on the new schema | 501 of 502 integration tests pass. The other one only expects 0020 to be the newest migration |
| Load check, 3 runs each | No slowdown: a claim takes 2.0 to 2.7 ms before and 1.8 to 2.0 ms now. 40 KB of write-ahead log per run in both cases |
| A whole run in the real Tempo | One trace holds the request and all 5 attempts |
| Secret and npm scans | Clean; 0 known vulnerabilities |
| Local stack | Upgraded with its data; all 24 runs are still there. It runs without monitoring |

**Problems the checks found, now fixed:**

- `RelayPassFailing` stayed on for up to 10 minutes after the repair. It now ends with the first success.
- The collector was killed for lack of memory when Tempo was away and many traces came. Tempo itself was killed at about 5,000 spans per second.
- The dashboard kept showing the last good value of a scheduler that had stopped.

**For the owner's review at the gate:** the newest releases of three monitoring images contain libraries with known problems that their vendors have not yet updated: Grafana 1 critical and 63 high entries, Tempo 12 high, Prometheus 9 high; the collector has none. They were not examined one by one. The programs are optional and published on this computer only. They need newer releases, or a decision, before any deployment.

**Limits:** alerts are shown but sent to nobody; who should receive them, and how, is the owner's decision. Nothing watches Prometheus itself. An alert for old backups must wait for the backups of Phase 7. The numbers of PostgreSQL itself, such as its disk, are not collected. Tempo shows a trace about 30 s after it arrived. The two failures of the live check prove two alerts on a real system; the other 11 are proven only with made-up numbers until slice 6.5.

### Slice 6.5, 2026-12-30

- **Runbooks:** [one section per alert](runbooks/alerts.md), and every alert links to its own. All 13 were raised in a real local stack and ended after the repair in their section.
- **Stopping under load:** every API, scheduler and worker was replaced while clients kept starting runs. See [stopping](low-level-design.md#stopping).
- **Planted secrets:** more than 25 made-up credentials and texts, searched in everything that the real programs write. None was found where it does not belong.
- **Every route:** all 42 routes of a workspace were tried with every role, with a token of every permission, as a stranger, from another website and with hostile text.
- **Threat model:** each row was compared with its test. Two promised tests did not exist completely; they are the ones for every route.

| Risk | Control | Proof |
|---|---|---|
| A replaced program loses or repeats work | It ends what it has begun | About 200 runs in each test: every accepted one finished, with one attempt per task. The longest stop took 0.85 s |
| A search for secrets finds nothing because it looks in the wrong place | Every place must also contain a text that belongs there | Planted values in logs, settings and images are all reported |
| A new route has no access test | The table is compared with the API's description | A missing row fails the test |
| A runbook does not work when it is needed | Each was followed with an injected failure | [Results](runbooks/alerts.md#followed-on-2026-12-30) |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 178 unit, 17 contract, 524 integration and 52 browser tests, none skipped |
| Deliberate mistakes in the new code and in what it checks | 17 of 17 caught |
| Real sign-in through Keycloak | Pass, in a separate copy of the stack |
| Load check | Pass; no run was lost or repeated, and every counter agrees. 203 tasks/s with 1 tenant and 248 with 50, both within the range seen before |
| Secret, npm and image scans | Clean, or without an available fix. CI now scans the PostgreSQL image too |
| Local stack | Runs the final code; all 24 runs are still there. No migration in this slice |

**Problems the checks found, now fixed:**

- A name with half of a Unicode character caused a 500. It is now refused with 400.
- Docker killed programs after 10 s, exactly as long as they may take to stop. It now waits 15 s.
- Two runbook sections were wrong or incomplete, and were corrected after they had been tried.

**Limits:** the runbooks were tried by the one who wrote them. An API that stops refuses new connections at once, so without a proxy that knows other replicas, clients must repeat those requests. The drain test uses short tasks; a separate test covers tasks that take longer than a worker may wait. The API and the console can reach the internet, because the API needs the sign-in provider; nothing restricts that yet. The search for secrets proves only what it searched for.

### Phase 6 gate, 2026-12-30

| Gate requirement | Result |
|---|---|
| Applicable security tests are green | Pass. The tests against SSRF do not apply yet, because no handler sends requests |
| No unresolved exploitable high or critical issue | None known in Relay. Nothing with an available fix is left in its packages or images, or in PostgreSQL's image. What has no fix was examined for Relay's own images and for the critical entries; see the [remaining risks](security/threat-model.md#residual-risks). The monitoring images do contain problems with a fix, but no newer release |
| An alert fires on an injected failure | Pass, for all 13 |
| A trace is visible | Pass; one trace in the real Tempo holds the request and all 5 attempts |
| No secrets in logs | Pass; also none in metrics, traces, container settings, images or unexpected columns |
| Graceful drain works | Pass, under load |
| No public exposure before this | Kept; every port of the local stack is open on this computer only |

CI passed on commit `0a03cbf`, from a clean checkout: checks, integration, browser tests, the full stack, monitoring and the supply-chain scans.

**Phase 6 gate: approved** by the owner on 2026-12-30, with these points:

1. [ADR 0011](adr/0011-request-limits-per-address.md), limits per address, is accepted.
2. [ADR 0012](adr/0012-tracing-through-stored-context.md), tracing with two smaller packages instead of the approved large one, is accepted. They were added in slice 6.3 before the owner was asked, which the rules require first.
3. Audit events are kept for 365 days ([ADR 0007](adr/0007-deployment-and-retention.md)).
4. The monitoring images with known problems stay, as an optional part of the local stack only.
5. Alerts are shown, but sent to nobody. Who should receive them can wait until Phase 7.

## Phase 7 progress

The [backlog](backlog.md) splits the phase into five slices.

### Slice 7.1, 2026-12-30

- **Releases:** `npm run release` builds all five images from one commit and records exactly which images they are. See [releases](architecture.md#deployment).
- **Versions:** every log line, the metrics and the traces name the version. In production, a program without one refuses to start.
- **CI** builds a release for each push and scans those images instead of the development ones. It publishes nothing.
- **Failed tests in CI** are now named where everybody can read them, without a login.

| Risk | Control | Proof |
|---|---|---|
| Something gets in that nobody committed | The source is taken from the commit | A planted file in the folder is not in the image |
| Another image is started than the one that was checked | The release file holds the content IDs | A swapped, a missing and a foreign image are refused |
| A release has a login without a password | The contents of each image are read before it is accepted | A planted login is found, also when the release file was changed with it |
| The same version means two different things | A release is never built twice | Test |

| Check | Result |
|---|---|
| Unit, contract, integration and release tests | Pass; 179 unit, 17 contract, 524 integration and 6 release tests, none skipped |
| Browser tests | 52 pass, four times in a row, once with ten busy programs beside them |
| Deliberate mistakes in the release build | 7 of 7 caught |

**Later explained:** the browser tests failed once in CI, on the merge to `main` (`3ddf8be`), without a known test name. They failed again in slice 7.2, this time with the name. That mistake is fixed there. It is probably the same one, but the old log cannot be read to prove it.

**Limits:** a release stays on the computer that built it, and its file is not signed. Building a commit again on another computer gives images with other IDs. The images have not yet run with production settings; that is slice 7.2.

### Slice 7.2, 2026-12-30

- **Staging:** `npm run staging:up` starts a release with production settings on this computer. Relay had never run with them before. See [deployment](architecture.md#deployment).
- **HTTPS:** Caddy is the only program with an open port ([ADR 0013](adr/0013-https-proxy.md), approved by the owner on 2026-12-30).
- **Closed networks:** no program of Relay can reach the internet any more. This closes the limit from slice 6.5, in staging.
- **Real addresses behind a proxy:** the console can name a proxy that it believes.

| Risk | Control | Proof |
|---|---|---|
| Something else than HTTPS can be reached | One published port, on this computer only | The test lists every port, and tries HTTP and an old protocol |
| Database traffic is readable, or goes to an impostor | TLS 1.3 only, and the certificate is checked | A connection without encryption and one with a wrong certificate are refused |
| Visitors invent addresses behind the new proxy | Only the entry that a named proxy added counts | Made-up addresses through the real proxy, and unit tests |
| The proxy repeats a request that changes something | It never does | A program that breaks off after it received a request |
| Sign-in codes get into the proxy's log | Addresses and headers are left out | A planted code, cookie and token |

| Check | Result |
|---|---|
| Unit, contract, integration and browser tests | Pass; 180 unit, 19 contract, 524 integration and 55 browser tests, none skipped |
| Staging, from outside | 13 of 13 pass: a real sign-in, a run with live events, and what must not work |
| Deliberate mistakes in staging and the console's address rule | 10 of 10 caught. One was missed at first and made the port test stricter |
| Memory | About 570 MB for all programs without load, beside the development stack |

**Problems the checks found, now fixed:**

- The official Caddy 2.11.9 contains a Go version and libraries with at least six known high-severity problems. Relay builds the same version itself with corrected ones. The owner approved this on 2026-12-31.
- The first text of ADR 0013 promised that the proxy never repeats a request. A GET can be repeated once when a kept connection breaks; a request that changes something is not.
- On Linux, the API and the workers could not read the proxy's certificate, because Docker copies it with rights for one user only. Docker on a Mac ignores that, so only CI showed it. The rights are now set, and a test checks them on every system.
- The test of invented addresses failed when it ran twice within a minute, as in CI, because Relay reports a refused address only once a minute. It now also accepts the report of the minute before, and compares the address with those of all programs. An earlier explanation, that Docker passes lines on late, was wrong.
- A large request that the API refused early (401, 413, 415 or 429) sometimes became an error 500. The API closed the connection while the console was still sending. CI showed it once; on Linux it was 3 of 480 requests. The API now waits for the rest of the request, up to 1.3 MB, and the console refuses a request itself that announces too much. A test makes this happen every time, and failed before the fix.
- A table wider than a phone could not be reached with the keyboard for a moment after it appeared. The page waited for the browser to report the size, which takes longer on a slow computer. It now measures before it shows the table. A new test turns the browser's report off, and failed before the fix.

**Limits:** Keycloak only stands in for a real provider, and forgets its sessions when it restarts. The database's certificate lasts two years and is not renewed. After a change to a network in `compose.yaml`, staging must be stopped once before it starts again. Docker hides the visitors' real addresses here, so all share one limit. Monitoring is not part of staging. There is one replica of each program except the worker, so an upgrade still interrupted; slice 7.3 changed that.


### Slice 7.3, 2026-12-31

- **Upgrade:** `npm run staging:up` puts a new release in the place of a running one. It starts beside the old one, gets all new requests at once, and the old one stops after its open requests have ended ([ADR 0014](adr/0014-upgrades-beside-the-old-release.md), approved by the owner on 2026-12-31, after it was built).
- **Rollback:** `npm run staging:rollback` does the same with the release before. The schema stays.
- **The previous version on the new schema:** `npm run test:previous` runs the old version's own tests on today's schema, and refuses a published migration that changed. In CI for each push.

| Risk | Control | Proof |
|---|---|---|
| A request is lost or refused at the switch | New requests move at once; the old release waits 16 s for open ones | Starts, slow uploads, lists, pages and a session under load, without a single retry |
| An accepted run is lost, or a task is done twice | Workers finish their tasks before they stop | Each accepted run succeeded with one attempt for each task |
| A live stream misses an event | It goes on from the last event | One stream over the switch: no event missing or repeated |
| The new release does not start | Nothing is switched before it is ready | A release with a refused setting: the same old containers go on, and nobody notices |
| A migration breaks the version that still runs | Add first, remove later | The test upgrades to a real new migration and goes back; the old version's 502 tests pass on today's schema |
| An open page meets another version | A console only reaches its own API; the switch is one step | A browser that stayed open over an upgrade of the console: the next click loads the page anew, without an error |

| Check | Result |
|---|---|
| Unit and contract tests | Pass; 181 unit and 19 contract tests, none skipped |
| Staging, from outside | 13 of 13 pass |
| Version `8f119c9`, before migration 21, on today's schema | 502 of 502 pass |
| Upgrade and rollback under load, in CI | Pass in both runs, on `c4853a4` and `af1dd53`: no refusal and no retry. All eight CI jobs passed on `af1dd53` |
| Upgrade and rollback under load, on this computer | About 50 s each, of which 16 s are waiting. **Not reliable here:** see below |

**Problems the checks found, now fixed:**

- When all new programs started at once, the old release refused some requests with 503, because the tenant's lock was held for longer than 500 ms. The programs now start one after another.
- The database was moved to disk when memory was short, while it held locks that everybody waited for. It is now never swapped. With the same shortage, no statement was slow any more.
- Caddy kept unused connections longer than the console does, so a request could be sent on a connection that was just closing. It now gives them up first.
- The sign-in provider gave the demo user a new ID at each start, so the workspaces of before seemed lost. The ID is now fixed.
- The test itself waited for ever when an answer broke off. That is now a failure.

**Limits:** On this computer, the test for refused requests is not reliable. It has 8 GB of memory, of which macOS had moved 4.5 GB to disk, also parts of Docker. Some runs passed completely; in others, up to 2% of the starts were refused with 503. In one, while the computer was busy with other programs, 12% of all requests were refused or got no answer. The same load without an upgrade had none in 2.5 minutes. CI has 16 GB and is the judge. So an upgrade needs free memory for a second release; one took about 300 MB without load. The proxy, the database and the sign-in provider exist once; replacing them interrupts. Nothing here is highly available. `npm run test:sign-in`, for the development stack, has not run since the demo user got a fixed ID; the same file is tested in staging.


### Slice 7.4, 2027-01-01

The owner approved pgBackRest ([ADR 0015](adr/0015-backups-with-pgbackrest.md)).

- **Backups:** staging's database sends every change to encrypted backups at least once a minute. A program of its own makes a full backup each day and checks all of them each hour.
- **Restore:** `npm run staging:restore` brings the database back into a new volume, up to the last archived change or an earlier moment. It never touches the old one ([runbook](runbooks/restore.md)).
- **Alerts:** three new ones, for damaged backups, old or unchecked backups, and changes that do not arrive.

**Measured in real restores** (`npm run test:restore`): the database was killed under load, 50 s after the last archived change, and the whole staging stack was brought back.

| | Target | First run | Second run, on a database that had been restored before |
|---|---|---|---|
| Lost work (RPO) | 5 min | 50 s | 50 s |
| Until a person had signed in and finished a new run (RTO) | 60 min | 128 s | 96 s |
| of which the restore itself | | 13 s | 10 s |
| Accepted runs that were lost | | 131 | 145 |

The database had 117 MB, and the time includes no person who has to notice the loss and decide. So this says nothing about a large database. In theory, up to about a minute of work is lost, or more if archiving has failed; the alert comes after 5 minutes.

| Risk | Control | Proof |
|---|---|---|
| A good database is overwritten | A restore writes only into a new, empty volume, and only when staging is stopped | It refused a volume with a database, and a running stack |
| A backup is broken and nobody knows | The check compares backups, files and the log every hour | A changed file, a missing file, a missing backup, a changed list of files, a changed log and a gap in the log: each found, and shown in the metrics |
| Somebody reads the backups | Encrypted; the key is a file of its own | Planted text and the key were searched in backups, database, logs and settings; a wrong key was refused |
| A charge happens twice, because the restored database does not know of it | Runs with such a task are paused until a person decides | In a real restore, and against PostgreSQL in the integration tests |
| A new, empty database writes into the backups of the old one | pgBackRest compares the identity of the database | Tried by hand: refused, nothing changed |

| Check | Result |
|---|---|
| Unit, contract and integration tests | Pass; 181 unit, 19 contract and 530 integration tests, none skipped |
| Staging, from outside | 14 of 14 pass |
| Restore | 6 of 6 pass |
| Version `c5b2ded`, before migration 22, on today's schema | 524 of 524 pass |
| Scan of the database image | No problem with a known fix. pgBackRest and libssh2 have no critical entry |
| Alert rules | Pass: each new alert fires, ends, and stays quiet where there are no backups |

**Problems the checks found, now fixed:**

- pgBackRest's `verify` says "ok" when every backup is gone, and nothing at all about a missing file of the log. Relay's own check finds both.
- A system without any backup would have reported an age of 0 instead of an infinite one, so the alert would never have fired. In PostgreSQL, `greatest(0, NULL)` is 0. A test found it before it was used.
- In CI, the test for a changed file failed at first, because Linux lists files in another order and the test had changed one of two copies of a backup's list of files. A restore still works then, tried by hand; with both copies changed, the check finds it. The test now changes a data file, and both copies as a case of its own.
- A metric with a label kept its last value after the number was gone. It now disappears.

**Limits:** The backups lie on the same computer, so they do not help if the computer is lost. The specification asks for storage elsewhere; that needs a decision about cost. Nobody has a second copy of the key unless the owner makes one. Staging has no Prometheus, so the new alerts are proven with made-up numbers and the metrics of the real scheduler, but not in one piece. A run that was accepted in the lost minute is gone, and a client that sends it again starts it a second time. Each restore leaves the old database behind, about 120 MB here.

CI passed on commit `98cdf7b`: all eight jobs, with the restore test on a clean computer.

### Slice 7.5, 2027-01-01

- **[High availability](high-availability.md):** a design with two data centres, what each failure would do, costs from a public price list, and ten gaps between the design and the code. Nothing was bought or deployed.
- **One gap is closed:** the database could only be set up by a superuser, whom no managed database offers. It now also works for an administrator who may create roles.
- **[Runbook for upgrades](runbooks/upgrade.md):** upgrade, rollback, what an upgrade does not replace, and how to change a password.
- **[Threat model](security/threat-model.md):** each row was compared with the code and its test.

| Risk | Control | Proof |
|---|---|---|
| The setup on a managed database writes passwords into the log of its provider | It refuses a server that would do so | Both cases against a real PostgreSQL |
| A route changes something without an audit entry | Each of the 19 is used once and must leave one entry with its user | The test failed, as it should, when one entry was removed on purpose |
| Input gets into the text of a statement | A unit test allows only known constants there | The test passes on today's code, and fails on anything new |
| A runbook does not work when it is needed | Its commands were run on staging as written | See below |

**What the review of the threat model found:** two rows named tests that did not exist, a lint rule against SQL injection and a test that covers all audit entries. Both exist now, and found no fault in the code. Two rows were out of date or said too much. Three remaining risks were missing.

**The runbook on staging,** from `551ca60` to `34b2cfc`:

| Step | Result |
|---|---|
| Backup | 8 s |
| Upgrade | 75 s; the old release worked until the switch |
| Rollback | 62 s |
| New password for the workers | They connect with it and finish runs; nothing about it in PostgreSQL's log |
| Stop and start of everything | 84 s, which is an interruption |
| `test:staging` after each step | 14 of 14, except once; see the next paragraph |

**Found by trying it:** `test:staging` made a new workspace each time. After enough runs the account reached its limit, and the check failed although staging was fine. It now uses the same workspace again.

**Found by CI:** on commit `1b6d9a8`, the search for secrets failed once. No secret was in a wrong place. The test kills a worker, and sometimes did so before the output it looks for later was stored. With that moment made longer on purpose, it failed in 2 of 3 runs, and in none of 4 after the test waits for the output.

| Check | Result |
|---|---|
| Unit, contract and integration tests | Pass; 182 unit, 19 contract and 534 integration tests, none skipped |
| Browser tests | 55 of 55 pass |

**Limits:** The design is calculated, not tested. A standby that takes over was never tried, and the prices are from one provider and one day. The runbook was tried by the one who wrote it. The passwords of the sign-in provider and the key of the backups have no tested way to be changed.

### Phase 7 gate, 2027-01-01

| Gate requirement | Result |
|---|---|
| Staging, or a representative local deployment, can be reproduced | Pass. CI builds a release from a clean checkout and starts staging with it. It is local; nothing was deployed elsewhere |
| Smoke test | Pass; 14 tests from outside, over HTTPS with a real sign-in |
| Migration tested | Pass. A real migration under load, and the tests of the version before it on today's schema |
| Rollback tested | Pass, under load. The schema stays. Only one release back is tested |
| Restore tested | Pass, in a new place, after the database was killed under load |
| The actual topology is documented | [Architecture](architecture.md): one computer |
| RPO and RTO measured | 50 s and at most 128 s, against targets of 5 min and 60 min. With 117 MB of data, and without the time a person needs to notice and decide |
| A single computer is not called highly available | Kept. [The design](high-availability.md) says first that it was not built |
| Blockers | The specification asks for backups off the computer. That needs storage, and so a decision |

CI passed on commit `22785f8`, from a clean checkout: all eight jobs.

**Phase 7 gate: approved** by the owner on 2027-01-02, to be merged once CI was green. Two points were raised with the gate and not decided, so nothing changes for now:

1. Backups stay on this computer. Storage elsewhere is needed before Relay holds real data.
2. Alerts are sent to nobody. Somebody must receive them before Relay runs for others.

## Phase 8 progress

### Slice 8.1, 2027-01-02

- **`npm run benchmark`** measures a fixed workload on real programs, each time on a new database, and keeps the raw results ([method and first numbers](performance/benchmark.md)).
- **`npm run test:load`** uses the same code now.

| Risk | Control | Proof |
|---|---|---|
| A fast result hides lost work | Every accepted run and every counter is checked | A missing, an unfinished and an incomplete run, and a wrong counter: each makes it fail |
| Other programs distort the numbers | Warnings beside each result; nothing is left out | Unit tests, and real runs with 6.4 GB moved to disk |
| The generator is the bottleneck | It reports how late it was | Late by 23.7 ms at p99 in the worst repetition, and reported |

| Check | Result |
|---|---|
| Unit, contract and integration tests | Pass; 189 unit, 19 contract and 535 integration tests, none skipped |
| Two sets of three repetitions, with free memory | Throughput and p50 within 2%, p95 within a few ms. p99 is not comparable: 48 and 15 ms |

**Found:** in the first minute of a new database, a single busy tenant waits about 2 s at p95 instead of 25 ms, because PostgreSQL has no statistics yet and reads far too many rows while the tenant is locked. Phase 3 had the same fault and did not notice it ([evidence](performance/benchmark.md#the-first-minute-of-a-new-database)). The benchmark now measures the time after that, and `--fresh` the time before. Slice 8.5 decides whether to prevent it.

**Limit:** the numbers need a computer with free memory. Before the browser and the development stack were closed, only throughput repeated.

### Slice 8.2, 2027-01-02

All numbers and their limits are in the [benchmark report](performance/benchmark.md).

| Measured on the development laptop | Result |
|---|---|
| The declared peak for 10 minutes, with 50 tenants and with 1 | All targets met; 60,000 runs, none lost, no attempt repeated |
| 1, 2 and 4 workers | 177, 355 and 686 tasks/s, almost even |
| Where more stops helping | 8 workers, about 905 tasks/s: the laptop's processor is full |
| One tenant alone | At most 456 to 498 tasks/s, because of its lock |
| A noisy tenant beside 50 others | Their tasks start as fast as before (F18). Their start requests slow down from 14 to 211 ms at p95 |
| Overload | Refused with 429; everything accepted finishes |
| API with k6 | Up to about 2,000 reads/s beside 50 starts/s, then the laptop is full |

**For slice 8.5,** found here and not yet fixed:

1. One flooding tenant can occupy all database connections of the API, so others wait to start runs. One of three repetitions missed the target of 250 ms.
2. In the first minute of a new database, one busy tenant waits about 2 s, for lack of statistics.

**Limits:** everything shares one laptop, whose commits are far faster than durable storage. The 10 minutes ran once per case. p99 does not repeat.

| Check | Result |
|---|---|
| Unit, contract and integration tests | Pass; 189 unit, 19 contract and 535 integration tests, none skipped |

## Known blockers

None. The laptop needs free memory for the benchmarks, so the browser and the development stack are closed for them.

## Owner decisions for Phase 8, 2027-01-02

- Phase 8 starts after the merge of Phase 7.
- The benchmarks run on the development laptop. The load generator, Relay and the database share it, so the results compare variants and find bottlenecks. They do not prove the targets for production.

## Next action

1. Slice 8.3: the same with at least 1 million old tasks.
