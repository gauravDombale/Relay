# Low-level design

Status: **Approved 2026-12-27.** Items marked **added** were agreed on 2026-12-27 as additions to the original specification.

## 1. Workflow definition

```json
{
  "schemaVersion": 1,
  "inputSchema": { "type": "object", "required": ["url"], "properties": { "url": { "type": "string" } } },
  "runTimeoutMs": 3600000,
  "nodes": [
    { "id": "fetch", "type": "demo.fetch", "handlerVersion": 1, "dependsOn": [],
      "input": { "url": { "$ref": { "from": "run", "path": ["url"] } } },
      "timeoutMs": 30000, "retry": { "maxAttempts": 3, "baseDelayMs": 500, "maxDelayMs": 10000 } },
    { "id": "extract", "type": "demo.extract", "handlerVersion": 1, "dependsOn": ["fetch"],
      "input": { "body": { "$ref": { "from": "node", "node": "fetch", "path": ["body"] } } },
      "timeoutMs": 30000, "retry": { "maxAttempts": 3, "baseDelayMs": 500, "maxDelayMs": 10000 } }
  ]
}
```

**Compiler checks, in order:** size → schema → duplicate IDs → known handler and version → valid config → dependencies exist → edge limit → cycles (Kahn, O(V+E)) → depth → references → retry limits. Errors carry a stable code and the node ID.

**References** are arrays of path segments, at most 10 long. A node reference must name a direct or transitive prerequisite. Lookups use own properties only and reject `__proto__`, `prototype` and `constructor`. A missing value fails the attempt with `INPUT_REF_MISSING`.

**Hash:** SHA-256 of the RFC 8785 canonical JSON. The snapshot also stores each handler's effect class.

`runTimeoutMs` is **added**: 1 second to 7 days, 24 hours by default. It counts from the moment the run is accepted, including time in the queue and time while paused. On expiry the scheduler cancels the run with the reason `RUN_TIMEOUT`, reusing the cancel path instead of adding a state. A person cannot give that reason, so it always means a timeout. Each run keeps the deadline it started with. A rerun gets the full time again.

`maxActiveTasks` is **added**: 1 to 100, optional. It limits how many tasks of one run run at the same time. Without it, only the tenant's limits apply.

## 2. State machines

### Run

```mermaid
stateDiagram-v2
  [*] --> QUEUED
  QUEUED --> RUNNING: first claim
  QUEUED --> PAUSED: pause
  QUEUED --> CANCELLING: cancel
  RUNNING --> PAUSED: pause
  RUNNING --> CANCELLING: cancel
  RUNNING --> SUCCEEDED: all succeeded
  RUNNING --> FAILED: all terminal, some failed
  PAUSED --> RUNNING: resume, was started
  PAUSED --> QUEUED: resume, never started
  PAUSED --> CANCELLING: cancel
  PAUSED --> SUCCEEDED: last in-flight task settles
  PAUSED --> FAILED: last in-flight task settles
  CANCELLING --> CANCELLED: no active attempts
  SUCCEEDED --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

If nothing is active, cancel passes through `CANCELLING` to `CANCELLED` in one transaction and writes both events.

| Current state | pause | resume | cancel | rerun |
|---|---|---|---|---|
| QUEUED, RUNNING | → PAUSED | no change, 200 | → CANCELLING | 409 |
| PAUSED | no change, 200 | → RUNNING or QUEUED | → CANCELLING | 409 |
| CANCELLING | 409 | 409 | no change, 200 | 409 |
| CANCELLED | 409 | 409 | no change, 200 | new run |
| SUCCEEDED, FAILED | 409 | 409 | 409 | new run |

### Task

```mermaid
stateDiagram-v2
  [*] --> BLOCKED: has parents
  [*] --> READY: root
  BLOCKED --> READY: all parents succeeded
  BLOCKED --> SKIPPED: a parent failed or was skipped
  READY --> RUNNING: claim
  RUNNING --> SUCCEEDED: fenced completion
  RUNNING --> RETRY_WAIT: retryable, attempts left
  RUNNING --> FAILED: permanent, exhausted or needs review
  RUNNING --> CANCELLED: settles while run is CANCELLING
  RETRY_WAIT --> READY: due
  BLOCKED --> CANCELLED: cancel
  READY --> CANCELLED: cancel
  RETRY_WAIT --> CANCELLED: cancel
```

Every pair not shown is invalid and changes nothing. A task is skipped as soon as any parent fails, even if other parents are still running.

**Cancel against completion:** both lock the run, so one commits first. If cancel wins, a later success is discarded and the task becomes `CANCELLED`. If completion wins, the success stands.

## 3. Data model

```mermaid
erDiagram
  tenants ||--|| tenant_limits : has
  tenants ||--|| tenant_runtime : has
  tenants ||--o{ memberships : has
  users ||--o{ memberships : has
  users ||--o{ user_sessions : has
  tenants ||--o{ api_tokens : has
  tenants ||--o{ workflows : owns
  workflows ||--|| workflow_drafts : has
  workflows ||--o{ workflow_versions : publishes
  workflow_versions ||--o{ workflow_schedules : pinned_by
  workflow_schedules ||--o{ schedule_firings : fires
  workflow_versions ||--o{ workflow_runs : pinned_by
  schedule_firings |o--o| workflow_runs : starts
  workflow_runs ||--o{ task_runs : contains
  workflow_runs ||--o{ task_edges : contains
  task_runs ||--o{ task_attempts : has
  workflow_runs ||--o{ run_events : records
  tenants ||--o{ idempotency_keys : has
  tenants ||--o{ audit_events : records
```

Every tenant-owned table has the primary key `(tenant_id, id)` and composite foreign keys that include `tenant_id`.

| Table | Important columns |
|---|---|
| `tenant_limits` | max_active_tasks, max_open_runs, max_ready_tasks, max_stored_bytes, max_schedules |
| `task_type_limits` | handler_type, max_active; primary key (tenant, handler_type). No row means no limit |
| `tenant_storage` | definition_bytes: drafts and versions, counted by a trigger |
| `system_limits` | One row for the whole system: max_ready_tasks |
| `tenant_runtime` | active_tasks, open_runs, ready_tasks, run_bytes, last_claimed_at; CHECK all counters ≥ 0 |
| `user_sessions` | id_hash, user_id, expires_at, revoked_at |
| `workflow_versions` | workflow_id, version_no, definition, content_hash; unique (tenant, workflow, version_no); updates rejected by trigger |
| `workflow_runs` | version_id, status, input, total, succeeded, failed, unfinished, active, ready, next_event_seq, deadline_at, started_at, finished_at, cancel_reason, trace_context |
| `task_runs` | run_id, node_id, state, claimable, pending_parents, available_at, attempt_count, max_attempts, fence, lease_owner, lease_expires_at, attempt_deadline, handler_type, handler_version, effect_class, output, error; unique (tenant, run, node) |
| `task_edges` | run_id, parent_task_id, child_task_id |
| `task_attempts` | task_id, attempt_no, fence, worker_id, started_at, finished_at, outcome, error; unique (tenant, task, attempt_no) |
| `run_events` | run_id, seq, type, payload_version, payload, at; primary key (tenant, run, seq) |
| `idempotency_keys` | actor, operation, key, request_hash, run_id, expires_at (24 hours); unique (tenant, actor, operation, key) |
| `schedule_firings` | key (tenant, schedule_id, scheduled_at); status, reason, run_id, missed_since |
| `worker_instances` | id, state, slots, handler types and versions, started_at, last_seen_at. For people only, never used for correctness. No tenant, because workers serve all of them ([worker status](#worker-status)) |

CHECK constraints tie state to fields. For example, a `RUNNING` task must have an owner, lease expiry and deadline, and any other state must have none.

`claimable` is false while the run is paused, or while the run's own limit holds the task back. This lets the ready index skip such work without a join. Pause and resume update at most 100 task rows.

### Indexes

| Index | Serves |
|---|---|
| `task_runs (tenant_id, handler_type, handler_version, available_at, id) WHERE state='READY' AND claimable` | Claim |
| `task_runs (tenant_id, handler_type) WHERE state='RUNNING'` | Limits per task type |
| `task_runs (available_at) WHERE state='RETRY_WAIT'` | Retry promotion |
| `task_runs (lease_expires_at) WHERE state='RUNNING'` | Expired-lease sweep |
| `tenant_runtime (last_claimed_at) WHERE ready_tasks > 0` | Fair tenant choice |
| `task_edges (tenant_id, run_id, parent_task_id)` and the same with `child_task_id` | Readiness, skip, input loading |
| `workflow_runs (tenant_id, created_at DESC, id DESC)` | History pages |
| `workflow_runs (finished_at)`, `audit_events (at)`, `schedule_firings (scheduled_at)`, `idempotency_keys (expires_at)`, `user_sessions (expires_at)` | Finding what is too old |
| `task_runs (tenant_id, run_id, id)`, unique; `idempotency_keys (tenant_id, run_id)` | Checking references when a run is removed. Edges and attempts refer to a task together with its run, so both ends are always in one run |
| `workflow_runs (tenant_id, status, created_at DESC, id DESC)` and the same with `workflow_id` | Run search |
| `workflow_runs (deadline_at) WHERE finished_at IS NULL` | Run timeout |
| `task_runs (tenant_id, finished_at DESC, id DESC) WHERE state='FAILED'` | Failed tasks of a tenant |
| `workflow_schedules (next_fire_at) WHERE next_fire_at IS NOT NULL` | Due schedules |
| `workflow_schedules (backlog_retry_at) WHERE backlog_retry_at IS NOT NULL` | Schedules with a waiting firing |

Heartbeats change `lease_expires_at`, which is indexed, so they cannot use heap-only updates. This is acceptable because short tasks finish before their first heartbeat. Measured in Phase 3: 0.34 ms and 436 bytes of write-ahead log per heartbeat ([load check](performance/phase-3-load.md)).

## 4. Transactions

Lock order, for every transaction ([ADR 0004](adr/0004-lock-order-and-transition-functions.md)):

`idempotency key → schedule → tenant_runtime → run → tasks by id → attempts, events`

| Function | Called by | Locks |
|---|---|---|
| `start_run` and `rerun_run`, which both call `create_run` | api | idempotency key, tenant, new rows. A rerun also reads the earlier run without a lock, because an ended run never changes |
| `claim_tasks`, which calls `take_tasks` | worker | one tenant, runs by id, tasks by id |
| `heartbeat_task` | worker | one task only |
| `report_worker` | worker | its own row in `worker_instances`; a new worker also removes up to 100 rows older than a day |
| `load_task_input` | worker | none; requires the current fence |
| `complete_task` | worker | tenant, run, task, children by id |
| `control_run`, which calls `cancel_run` or `pause_run` | api | tenant, run, tasks by id |
| `settle_expired`, `promote_retries`, `expire_run`, which calls `cancel_run` | scheduler | one tenant: tenant, runs by id, tasks by id |
| `overdue_runs`, `expired_leases`, `tenants_with_due_retries`, `tenants_after`, `find_inconsistencies`, `queue_status` | scheduler | none; read only |
| `fire_schedule`, `retry_firing` | scheduler | schedule, tenant, new rows |
| `due_schedules`, `schedules_with_backlog` | scheduler | none; read only |

Rules for all functions: one round trip, `READ COMMITTED`, `lock_timeout` 500 ms, `statement_timeout` 5 s, `idle_in_transaction_session_timeout` 5 s. Candidates are read without locks, then locked in order and **rechecked**. Expiry checks use `clock_timestamp()` after the locks are held.

### `claim_tasks(worker, handlers, slots)`

1. Read up to 8 tenants that have a task this worker may start now, least recently claimed first. A tenant whose work is held back by a limit is left out, so it cannot stand in front of others.
2. Lock the first available `tenant_runtime` row with `SKIP LOCKED`. If all are busy, wait briefly on the first.
3. Allowed = min(free slots, 10, tenant quota left).
4. Read the oldest ready tasks of each type the worker supports, at most as many as step 3 allows and as the type's limit leaves free. So the cost does not grow with the queue of another type. Lock their runs by ID, then the tasks by ID. Recheck both.
5. For each task: state `RUNNING`, attempt + 1, fence + 1, owner, lease, deadline. Insert the attempt and `TASK_STARTED`.
6. Move the run from `QUEUED` to `RUNNING` if needed. Update counters and `last_claimed_at`.

### Limits and backpressure

| Limit | Default | Enforced | When reached |
|---|---|---|---|
| Running tasks per tenant | 50 | Claim, exact | Tasks wait |
| Running tasks per run, `maxActiveTasks` | None | Admission, exact | Tasks wait |
| Running tasks per tenant and task type | None | Claim, exact | Tasks wait |
| Open runs and ready tasks per tenant | 1,000 and 10,000 | Start and rerun, exact | 429 `QUOTA_EXCEEDED` |
| Stored bytes per tenant | 5 GiB | Start, rerun, and saving or publishing a definition | 409 `STORAGE_LIMIT_REACHED` |
| Ready tasks in the whole system | 100,000 | Start and rerun, approximate | 503 `TEMPORARILY_UNAVAILABLE` |
| Requests per address and minute | 6,000 | Every request, per API process ([ADR 0011](adr/0011-request-limits-per-address.md)) | 429 `TOO_MANY_REQUESTS` |
| Sign-in requests per address and minute | 60 | `/auth/login` and `/auth/callback`, per API process | The same; a browser is led to the sign-in page |
| Size of a request | 1.2 MB | API, and the console if the size is announced; it holds at most 1.3 MB of any other | 413 `PAYLOAD_TOO_LARGE` |
| Time to receive a request | 10 s | API within 1 s; console within 30 s, because Node looks that often | 408 or a closed connection |

An answer that the API knows early, such as 401, 413 or 429, waits until the request has arrived, up to 1.3 MB. Otherwise the API would close the connection while the console still sends, and the visitor could get a 500 instead.

- **Per run:** running and admitted tasks together never exceed the limit. `admit_tasks` lets the oldest waiting task through whenever an attempt ends, a retry becomes ready or a run resumes. The others stay out of the ready index, so a claim never reads past them. The reconciler reports `TASKS_HELD_BACK` if a task waits for no reason.
- A run gives its places in order. If no worker supports the task that is next, or its type is at its limit, it still keeps its place.
- **Per task type:** counted under the tenant's lock, over all runs and versions. Lowering a limit stops nothing that runs.
- **Between tenants:** they take turns, one claim each and at most 10 tasks per claim. Relay does not interrupt running tasks, so a new tenant can wait for a slot if long tasks fill every worker. The tenant's limit should therefore stay below the total number of slots.
- **Stored bytes** are definitions, inputs and outputs as text, plus 4 KiB for the history of each task. The result of accepted work is never refused, so a tenant can end above its limit. A definition may always become smaller. The total for definitions is a separate row, because saving one takes several round trips and must not hold the tenant's lock. A run and a definition stored at the same moment can therefore pass the limit together.
- **The whole system** is counted without a lock. An exact count would need one row that every transition of every tenant locks. Starts at the same moment can pass the limit together, by at most the ready tasks of those runs.

### `heartbeat_task` and `load_task_input`

Both require the current fence, the owner and an unexpired lease.

- A heartbeat never extends a lease past the attempt deadline. It returns `EXTENDED`, `CANCEL_REQUESTED` (also extended, so the worker can report the end) or `LOST`. The run status is read without a lock, so a cancel that commits a moment later is seen by the next heartbeat.
- The worker counts its lease from before it sent the request, so it always stops no later than the database expects.
- Only the outputs that the input mapping refers to are loaded. Together they may be 4 MiB; above that the task fails with `INPUT_TOO_LARGE`. The resolved input may be 256 KiB.

When a worker shuts down, it stops claiming and lets tasks finish for 80% of the shutdown limit. Then it aborts the rest without recording a failure, because the effect is unknown. A success that arrives just after the abort is still recorded.

### `complete_task(tenant, task, worker, attempt, fence, next, output, error, delay_ms)`

1. Lock tenant, run, task.
2. If this attempt was already settled **by its worker's own completion** under this fence, return `ALREADY_RECORDED`. This makes a lost response safe to retry. If the scheduler settled it (`LEASE_EXPIRED` or `TIMEOUT`), return `STALE`.
3. Require `RUNNING`, a matching fence, and an unexpired lease and deadline. Otherwise return `STALE` and change nothing.
4. If the run is `CANCELLING`: record `CANCELLED` and discard the result.
5. Success: store the output, decrement `pending_parents` on the children, and ready those that reach 0.
6. Failure: `RETRY_WAIT` if retryable with attempts left. Otherwise `FAILED`, then skip all blocked descendants.
7. Append events, update counters, and finish the run when `unfinished = 0`.

### `control_run(tenant, actor, roles, request, run, control, reason)`

It has the API's own rights: it checks the caller's access again, applies the control and writes the audit entry. The change itself is in `cancel_run` or `pause_run`. They have the engine's rights and therefore refuse any tenant except the one the transaction is limited to.

**Cancel**

1. Lock tenant, then run. If it is already `CANCELLING` or `CANCELLED`, return the status and change nothing. If it ended in another way, answer 409 `INVALID_TRANSITION`.
2. Lock the `BLOCKED`, `READY` and `RETRY_WAIT` tasks by ID and make them `CANCELLED`.
3. Append the events and update the counters. If nothing is running, the run is `CANCELLED` at once. Otherwise `complete_task` or `settle_expired` ends it with the last attempt.

A handler that stops because of the cancel is stored with the code `CANCELLED`. If its effect cannot be repeated and may have happened, the code is `REVIEW_REQUIRED`.

**Pause and resume**

1. Lock tenant, then run. A run that is ending or has ended answers 409. If there is nothing to change, return the status.
2. Pause makes the `READY` tasks not claimable. Resume makes them claimable again, with their old place in the queue.
3. Append `RUN_PAUSED` or `RUN_RESUMED`. A resumed run becomes `RUNNING`, or `QUEUED` if it never started.

Running attempts are not told about a pause. They finish, retry or expire as usual, and whatever that makes ready stays hidden until the run is resumed. If the last task ends during a pause, the run ends.

### Retry policy

`delay = random(0, min(maxDelayMs, baseDelayMs × 2^(attempt − 1)))`. A provider's `Retry-After` raises the delay, up to 15 minutes. The delay is computed in `domain` with an injected random source and stored as `available_at`.

| Error | Retried |
|---|---|
| `TRANSIENT`, `RATE_LIMITED` | Yes |
| `TIMEOUT`, `LEASE_EXPIRED` | Yes for `PURE` and `IDEMPOTENT`; otherwise `REVIEW_REQUIRED` |
| `PERMANENT`, `AUTH`, `VALIDATION`, `INPUT_TOO_LARGE`, `OUTPUT_TOO_LARGE`, `INPUT_REF_MISSING` | No |

### Rerun (R2)

A rerun is a new run with the version and input of a run that has ended. It stores `rerun_of` and `rerun_mode`. To use another version or input, start a run in the normal way.

- `FULL` starts again from the beginning. Every effect happens again, also those of tasks that succeeded.
- `FROM_FAILED` (**added**) creates a new run that imports succeeded outputs from the old one and executes only the rest. Without this, a full rerun repeats side effects under new provider keys.
- An imported task is `SUCCEEDED` from the start, with `imported` set, no attempt, and one `TASK_IMPORTED` event. If every task succeeded, `FROM_FAILED` answers 409.
- Any `REVIEW_REQUIRED` node must be listed explicitly in the request, confirming that an operator checked the provider. This is audited. Only an admin or owner may do it ([ADR 0005](adr/0005-tenancy-auth-rls.md)). An editor or a token with `run:write` learns which tasks need a check, but gets 403 for naming them.
- **Added:** the same holds for every other task whose effect may have happened: not `PURE`, not succeeded, and with at least one attempt that did not report `effectNotPerformed`. An `IDEMPOTENT` task needs this too, because the new run has a new provider key, so the provider cannot recognize the repetition. The rule is one SQL function, `uncertain_tasks`. A missing name answers 409 `ACKNOWLEDGEMENT_REQUIRED` and lists the tasks; an unneeded one answers 422.
- A worker reports `effectNotPerformed` itself when the handler never started, for example because its input was missing.
- There is no foreign key to the earlier run, so retention can remove it first.

## 5. Sequences

### Start

```mermaid
sequenceDiagram
  participant C as Client
  participant A as api
  participant D as Postgres
  C->>A: POST /runs, Idempotency-Key
  A->>D: authorize, look up the key, read the published version
  A->>A: hash request, validate input
  A->>D: start_run(...)
  D->>D: insert idempotency key (a concurrent duplicate waits here)
  D->>D: lock tenant, check quotas
  D->>D: insert run, event and audit entry, build tasks and edges from the version, update counters
  D-->>A: committed run
  A-->>C: 202 run
  Note over C,D: Same key and request returns the same run. Same key, different request returns 409.
```

The key is looked up before the input is validated, so a retry still returns its run after a stricter version is published. The hash covers what the client sent, not the version it resolved to. `start_run` checks the caller's access again, in case it was withdrawn in between.

### Claim, heartbeat, complete

```mermaid
sequenceDiagram
  participant W as worker
  participant D as Postgres
  participant H as handler
  W->>D: claim_tasks(slots)
  D-->>W: task, fence 1, lease (committed)
  W->>D: load_task_input(fence 1)
  W->>H: execute(input, AbortSignal)
  loop every 10 s
    W->>D: heartbeat_task(fence 1)
    D-->>W: extended / lost / cancel requested
  end
  H-->>W: result
  W->>D: complete_task(fence 1)
  D->>D: record outcome, ready children, append events
  D-->>W: ACCEPTED
```

### Retry

```mermaid
sequenceDiagram
  participant W as worker
  participant D as Postgres
  participant S as scheduler
  W->>D: complete_task(TRANSIENT, delay)
  D->>D: RETRY_WAIT, available_at = now + delay
  Note over D: No lease is held while waiting. A restart loses nothing.
  S->>D: promote_retries()
  D->>D: due tasks become READY
  W->>D: claim_tasks()
  D-->>W: attempt 2, fence 2
```

### Cancel during execution

```mermaid
sequenceDiagram
  participant U as User
  participant A as api
  participant D as Postgres
  participant W as worker
  U->>A: POST /cancel
  A->>D: control_run(CANCEL)
  D->>D: run CANCELLING, pending tasks CANCELLED
  A-->>U: 200 CANCELLING
  W->>D: heartbeat_task
  D-->>W: cancel requested
  W->>W: AbortSignal fires
  W->>D: complete_task
  D->>D: task CANCELLED, run CANCELLED
```

A worker notices cancellation at its next heartbeat, so within about 10 s.

### Worker crash and stale result

```mermaid
sequenceDiagram
  participant W1 as worker 1
  participant D as Postgres
  participant S as scheduler
  participant W2 as worker 2
  W1->>D: claim (fence 1)
  Note over W1: stalls, heartbeats stop
  S->>D: expired_leases(), then settle_expired(fence 1), after 30 s
  D->>D: attempt 1 LEASE_EXPIRED, task RETRY_WAIT
  S->>D: promote_retries()
  W2->>D: claim (fence 2)
  W2->>D: complete (fence 2)
  D-->>W2: ACCEPTED
  W1->>D: complete (fence 1)
  D-->>W1: STALE, nothing changes
```

The sweep and retry promotion each run every 2 s, backoff after a lost lease is capped at 3 s, and an idle worker polls at least every 2 s. The worst case is 2 + 3 + 2 + 2 = 9 s, within the 10 s target while a slot is free.

The sweep also enforces attempt timeouts. A lease never extends past the attempt deadline, so a timed-out attempt always has an expired lease. It is recorded as `TIMEOUT` when the lease ran up to the deadline and `LEASE_EXPIRED` otherwise. Both values are stored, so a late sweep gives the same answer.

A sweep first cancels runs that have passed their deadline, then recovers expired leases, then releases due retries. In this order, a task of an overdue run is never tried again. A failure in one part does not stop the others. Overdue runs are listed without locks, at most 100 and at most 20 per tenant; `expire_run` checks each again under the tenant's lock.

Recovering a lease has two steps. The scheduler reads a list of expired leases without locks, at most 100 and at most 20 per tenant. `domain` decides between retry, failure and review. Then one call per task checks the fence and the lease again under the locks and applies the decision. If a tenant is locked, the pass skips the rest of its tasks and continues with other tenants.

A worker sends its next heartbeat after the normal interval or half of the remaining lease, whichever is shorter. So a slow claim or two failed heartbeats in a row do not lose a healthy task.

## 6. Schedules

A schedule pins one workflow version, and has a cron expression, a time zone, an input and two policies. A schedule without a `next_fire_at` is disabled. Built in slice 4.7.

**Firing.** The scheduler reads due schedules without locks. `domain` calculates which time to run and the next one, because PostgreSQL cannot read cron expressions. It uses the database's clock, which comes with the list. Then one call to `fire_schedule` locks the schedule row with `SKIP LOCKED` and checks that `revision` and `next_fire_at` are still what the scheduler saw. It inserts the firing, starts the run and advances `next_fire_at` in one transaction. The key `(tenant, schedule, scheduled_at)` prevents duplicates even if a check is wrong.

- **Same path as other runs:** the run is created by `create_run`, so limits, counters, events and audit apply. The actor is `system`, which the function accepts only from the engine role. The schedule therefore goes on when its creator leaves the tenant.
- **Misfire** after downtime: `FIRE_ONCE` (default) runs the latest missed time once; `SKIP` runs none. A time counts as missed when it is more than 60 s late. The firing keeps the first missed time in `missed_since`.
- **DST:** times are evaluated in the schedule's IANA zone. A skipped local time fires at the next valid instant. A repeated local time fires once, at its first occurrence. So a schedule for every 30 minutes pauses for one hour when the clocks go back; use `UTC` to avoid that.
- **Overlap (added):** `SKIP` (default) records a skipped firing if the previous run is still open; `ALLOW` starts another. A rerun of the previous run is not considered.
- **A limit refuses the run:** the firing is stored as `PENDING` and retried every 10 s, the oldest first, up to 10 per schedule. A new time waits behind those that wait. Beyond 10, the firing is recorded as skipped with `BACKLOG_FULL`, logged as an error and counted in `relay_scheduler_firings_total`.
- **Edits** take the same row lock. An edit keeps a time that is already due, unless it changes the expression or the zone. Enabling continues from now. Disabling gives up the firings that wait.
- **Limits:** 100 schedules for each tenant (`tenant_limits.max_schedules`). Names are unique in a tenant, so repeating a request cannot add a second schedule.

**Cron expressions** have five fields with lists, ranges, steps and English names. As in Unix, if both day fields are restricted, one match is enough. `@daily`, seconds, `L`, `W`, `#` and `?` are refused. The parser is our own, about 200 lines on Node's built-in `Temporal` ([dependencies](dependencies.md)).

## 7. API

Base path: `/api/v1/tenants/:tenantId`

| Method and path | Role | Notes | Release |
|---|---|---|---|
| GET, POST `/workflows`, GET `/workflows/:id` | viewer, editor | Cursor pages | R1 |
| GET, PATCH `/workflows/:id/draft` | viewer, editor | `If-Match` required; 412 if stale | R1 |
| POST `/workflows/:id/validate`, `/publish` | editor | 422 with node errors; publish needs `If-Match` and answers 200 if nothing changed | R1 |
| GET `/workflows/:id/versions` | viewer | Cursor pages, newest first, without definitions | R2 |
| GET `/workflows/:id/versions/:version` | viewer | | R1 |
| GET `/task-types` | viewer | What a definition may use, with the schema of each `config` | R2 |
| POST `/workflows/:id/runs` | editor | `Idempotency-Key` required; 202 | R1 |
| GET `/runs`, `/runs/:id`, `/runs/:id/tasks` | viewer | Cursor pages. **Added in R2:** `/runs` can be [searched](#run-search) | R1 |
| GET `/tasks/:taskId`, `/tasks/:taskId/attempts` | viewer | **Added:** the task with its output, which the task list leaves out because of its size | R1 |
| GET `/failed-tasks` | viewer | **Added:** tasks of all runs that failed for good, the latest first, with cursor pages. A rerun does not remove a task from it | R2 |
| GET `/runs/:id/events?after=` | viewer | `seq` is a string; continue with `nextAfter` | R1 |
| POST `/runs/:id/cancel` | editor | Idempotent; optional `reason`; answers 200 with the status | R1 |
| POST `/runs/:id/pause`, `/resume` | editor | Idempotent; no options; answers 200 with the status | R2 |
| POST `/runs/:id/rerun` | editor; with `acknowledge`: admin | Needs `Idempotency-Key` | R2 |
| GET `/runs/:id/events/stream` | viewer | Server-sent events, see [live events](#live-events) | R2 |
| GET `/workers` | viewer | **Added:** [worker status](#worker-status) | R2 |
| GET `/limits` | viewer | **Added:** limits and current use | R2 |
| PUT, DELETE `/limits/task-types/:type` | owner | **Added:** audited | R2 |
| `/schedules` CRUD, enable, disable | admin; reading: viewer | `If-Match` to replace | R2 |
| `GET /schedules/:id/firings` | viewer | | R2 |
| `/members`, `/api-tokens` | owner | Token shown once | R1 API, R2 console |
| GET `/audit-events` | admin | With the name of a current member or a token; anyone else has only an ID | R1 |

### Run search

`GET /runs` takes `status`, `workflowId`, `createdFrom` (included) and `createdBefore` (not included), in any combination, with the same cursor pages as without them. `status=OPEN` means every run that has not ended. Times are in UTC; the console turns the calendar days of the reader into such times. There is no search in inputs, outputs or errors.

Measured on 200,012 runs of one tenant, on the development computer with all data in memory: every search answered in 1.6 to 2.5 ms (median of 25). Without the two indexes, searches for something rare took 8.5 to 10.6 ms, and that grows with the history. The indexes cost about 2 kB of write-ahead log per run of one task (roughly 20% more) and 30 MB for these runs. A difference in the time for 300 runs was not visible.

### Worker status

Each worker calls `report_worker` when it starts, every 10 s, when it stops taking tasks and when it has ended. One report at a time, outside the work: a task never waits for a report, and a report that fails is only logged. A worker without a report for 30 s is shown as `SILENT`. It was killed, or it cannot reach the database; its leases decide what happens to its tasks, not this.

`GET /workers` returns the workers of the last hour, at most 100, and the task types that run or wait in this tenant now, with the number of running workers that support each. With 0, those tasks cannot start. Workers are shared, so a tenant sees how many there are, but only its own tasks on them. During a rolling upgrade, workers of a version before migration 0018 are not listed.

The exact request and response shapes are in [api/openapi.json](api/openapi.json), generated from the routes.

When a browser asks for a page and signing in fails, `/auth/login` and `/auth/callback` lead to the console's `/sign-in?problem=<code>`. Other clients get Problem Details.

Without a session, the console leads to `/sign-in?next=<page>`. The tab remembers that page until someone has signed in, so the API needs no parameter for it and always returns to the first page.

Unscoped: `/api/v1/me`, `POST /api/v1/tenants`, `/auth/login`, `/auth/callback`, `/auth/logout`, `/health/live`, `/health/ready`, and `/metrics` on a private port.

| Status | Example codes |
|---|---|
| 400, 422 | `INVALID_REQUEST`, `GRAPH_CYCLE`, `UNKNOWN_HANDLER` |
| 401, 403 | `UNAUTHENTICATED`, `FORBIDDEN` |
| 404 | `NOT_FOUND`, also used for another tenant's resources |
| 409, 412, 428 | `IDEMPOTENCY_MISMATCH`, `NOT_PUBLISHED`, `INVALID_TRANSITION`, `ACKNOWLEDGEMENT_REQUIRED`, `STORAGE_LIMIT_REACHED`, `REVISION_MISMATCH`, `PRECONDITION_REQUIRED` |
| 408, 413, 415 | `REQUEST_TIMEOUT`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE` |
| 429, 503 | `TOO_MANY_REQUESTS`, `QUOTA_EXCEEDED` and `TOO_MANY_STREAMS` with `Retry-After`, `TEMPORARILY_UNAVAILABLE` |

Names and reasons may contain any character except control characters and halves of characters, which PostgreSQL cannot store as JSON. Both are refused with 400.

### Stopping

On `SIGTERM`, each program ends what it has begun, within `SHUTDOWN_TIMEOUT_MS`. Compose waits 5 s longer before it kills a program.

| Program | What it does |
|---|---|
| API | Refuses new connections at once, answers the requests that it has, and ends live streams. A client repeats a refused request at another replica; with the same key, that is safe |
| Worker | Takes no more tasks, and lets the running ones finish for 80% of the time. See [above](#heartbeat_task-and-load_task_input) |
| Scheduler | Finishes the current round. Another scheduler, or the next one to start, goes on from what is stored |

### Live events

`GET /runs/:id/events/stream` sends the events after `Last-Event-ID`, or after the `after` parameter, and then new ones as they are committed.

| Message | Meaning |
|---|---|
| no name, with an `id` | One event, the same as in the list of events. The `id` is its number |
| `end` | The run has finished, and everything was sent |
| `resync` | Events are missing or were never written. Read the run again |
| `heartbeat` | Every 15 s, so that a dead connection is noticed |

- **PostgreSQL is the only buffer.** Each client has a position. One reader per watched run reads every second, from the position of the client that is furthest behind. Catching up and following live are therefore the same, and nothing can get lost between them.
- **Missing events are noticed**, because the numbers of a run have no gaps.
- **A slow client** has at most one batch of 256 events on its way, next to two buffers of 16 kB. Until it takes them, nothing more is read for it, and the others are not affected. After 30 s without taking anything, it is disconnected.
- **Limits:** 5 streams per person or token and 100 per replica; 3 reads at the same time, so that normal requests always find a database connection.
- **Access** is checked at the start and every 60 s, including the session or token itself.
- **When anything fails**, the stream ends without `end`. The client reads again and learns the reason.

The run page reads the run once, then listens. News makes it read the run and its tasks again; it never works out a state from events. After any loss it reads first and then listens again, and without a stream it asks every 2 s. A hidden page closes its stream.

## 8. Reconciliation

Every 60 s, one tenant per statement, the scheduler compares counters with actual rows and looks for impossible states, such as a non-terminal run with no unfinished tasks or a blocked task with no pending parents. It **reports and alerts**. Repair is a separate, audited operator command.

## 9. Retention

Every 60 s each scheduler removes what is too old. The database checks each age again, so a wrong list of runs removes nothing that is open or too young.

| Data | Kept | Setting |
|---|---|---|
| Finished runs with their tasks, edges, attempts and events | 30 days after they ended | `RETENTION_RUN_DAYS`, at least 1 |
| What happened at the times of a schedule | 30 days; a time that still waits stays | The same |
| Audit events | 365 days | `RETENTION_AUDIT_DAYS`, at least 30 |
| Idempotency keys and sessions | Until they expire | None |

- **Never removed:** open runs, drafts, published versions, members, tokens and schedules.
- **Small steps:** `purge_runs` removes at most 100 runs of one tenant in one transaction, and the scheduler ends a step at 50 tasks. A run is never split. One pass looks at 1,000 runs, so a scheduler can remove up to 1.4 million runs a day.
- **Lock order:** expired keys come first, as in a start, which locks its key and then the tenant. A key that another transaction uses is skipped and not waited for. A run whose key is in use stays until the next pass.
- **Storage** is given back with `run_bytes` in the same transaction. The size is read before the tenant's lock is taken, because a finished run cannot change.
- **Audit:** each step writes `run.purge` with the IDs of the runs, and `audit.purge` with the number and time range of the removed events. The actor is the system.
- **Afterwards:** the run answers 404, a stream that asks for removed events gets `resync`, and a rerun that imported its outputs keeps them.

## 10. Tracing

One trace shows a run from what started it to its last attempt ([ADR 0012](adr/0012-tracing-through-stored-context.md)).

| Span | Begins with | Parent | Facts beyond the IDs |
|---|---|---|---|
| `POST /api/v1/...`, the pattern of the route | The request | None; one from outside is ignored | Status, request ID. The run, if one was started |
| `schedule` | Each try to start a scheduled run | None | What came of it |
| `attempt <handler>` | The attempt | What started the run | Number, handler, worker, result, error code |
| `attempt lost` | The attempt, by the database's clock | What started the run | Number, what follows, error code |

- **Storage:** `start_run`, `rerun_run`, `fire_schedule` and `retry_firing` take the trace as their last argument. They set it for their own transaction, and the column's default picks it up, so `create_run` does not know about it. A CHECK accepts only a W3C `traceparent`. `claim_tasks` calls `take_tasks`, which is the claim itself, and then reads each run's context in a new statement. In the same statement, a run committed while the claim waited would seem to have none.
- **Logs:** `traceId` is in every line about a request, an attempt, a recovery and a schedule.
- **Not traced:** health checks, event streams, refused floods, unknown addresses and database statements.
- **Sampling:** the first span decides for the whole trace, and the decision is stored with the run.
- **Failure of the collector:** nothing waits for it. The number of spans in memory is limited, a warning appears at most once a minute, and `relay_trace_spans_total` counts what was sent, failed or dropped. At the end, a process gives the last spans a tenth of its shutdown time, and at most 1 s.

| Setting | Default |
|---|---|
| `TRACES_ENDPOINT` | None, so nothing is sent. The full address, such as `https://collector.example/v1/traces`. Production requires HTTPS |
| `TRACE_SAMPLE_PERCENT` | 100 |

## 11. Metrics and alerts

Each process offers its numbers at `/metrics`, for Prometheus. The API does so on a port of its own, `METRICS_PORT`, because users reach its main port. No label holds the ID of a tenant, run or worker.

| Question | Metric |
|---|---|
| How is the API? | `relay_api_request_seconds`, `relay_api_failures_total` (status 500 or more, without health checks), `relay_api_limited_total` |
| How much waits, and for how long? | `relay_queue_ready_tasks`, `relay_queue_active_tasks`, `relay_queue_oldest_seconds` |
| How long did tasks wait? | `relay_worker_dispatch_seconds`, from the moment a task was ready until it was claimed. Includes waiting for limits |
| How do attempts end? | `relay_worker_attempts_total` |
| Does the scheduler do its work? | `relay_scheduler_last_sweep_timestamp_seconds`, `relay_scheduler_late_seconds` for runs, leases, retries and schedules, `relay_scheduler_pass_seconds` |
| What did it repair or find? | `relay_scheduler_recovered_attempts_total`, `relay_scheduler_firings_total`, `relay_scheduler_inconsistencies_total` |
| Which release runs? | `relay_build_info`, always 1, with the label `version`. Logs and traces name it too |
| Could a lost database be restored? | `relay_backup_age_seconds` with the label `of`: `backup`, `check` or `archive`; `relay_backup_damaged`. Missing where there are no backups |
| Is there room? | `relay_worker_slots`, `relay_worker_running_tasks`, `relay_database_connections` and its `_idle` and `_max`, processor and memory |

- **Queue numbers:** each scheduler calls `queue_status` every 5 s. It returns one row for the whole system. If it fails, the numbers are missing instead of old.
- **The oldest waiting task** counts only if a worker could take it now. A task that waits for a limit of its own workspace, workflow or type is as it should be, and wakes nobody. The function reads one task per workspace and type through the index for claims, so a long queue costs no more than a short one.
- **Counters start at 0** for every known label. Otherwise the first error would not look like an increase.

The rules are in [alerts.yaml](../infra/monitoring/alerts.yaml).

| Alert | Fires when | Severity |
|---|---|---|
| `RelayServiceDown` | No API, scheduler or worker answers for 1 min | critical |
| `RelaySchedulerStuck` | No sweep has finished for 30 s, for another 30 s | critical |
| `RelaySchedulerLate` | Work has been overdue by more than 30 s for 1 min | warning |
| `RelayPassFailing` | One kind of the scheduler's work has failed more than 3 times, and has not succeeded for 5 min | warning |
| `RelayQueueOld` | A task that could run has waited for more than 30 s, for 1 min | critical |
| `RelayDispatchSlow` | p95 of the waiting time is above 2 s for 5 min, and a task that could run is waiting | warning |
| `RelayApiFailing` | More than 5% of the requests fail, and more than 5 in 5 min | critical |
| `RelayAttemptsFailing` | More than 25% of the attempts fail for 5 min, and more than 10 | warning |
| `RelayLeasesLost` | Workers lost more than 3 attempts in 10 min | warning |
| `RelayInconsistent` | A stored counter disagrees with the rows | critical |
| `RelayScheduledRunsLost` | Scheduled runs were skipped because too many waited | warning |
| `RelayPoolBusy` | A process uses more than 80% of its connections for 5 min | warning |
| `RelayBackupDamaged` | The last check found something that cannot be restored | critical |
| `RelayBackupOld` | No good backup for 26 h, or no check for 3 h, for 10 min | critical |
| `RelayArchiveLate` | No change has reached the backups for 5 min, for 1 min | critical |
| `RelayTracesLost` | Spans did not reach the collector | info |

**Limits of the monitoring stack:** Prometheus 192 MB, Grafana 256 MB, Tempo 192 MB and the collector 128 MB. A flood of traces must not end these programs: the collector holds at most 10,000 spans and then answers 503, and Tempo takes at most 1 MB per second, about four times what Relay sends at its highest measured speed. Relay counts what was refused. Numbers are kept for 7 days or 512 MB, and traces for 2 days.

Each rule has a test with made-up numbers in which it fires, ends and stays quiet. `npm run test:alerts` also breaks the real local stack in two ways. The alerts about something that happened, such as a lost attempt, end 10 minutes after the last time; the others end when the state is good again. Alerts are shown, but **not sent to anybody**. Only staging has backups, and it has no Prometheus yet, so there the numbers must be read with `npm run staging:check-backups`.

## 12. Backups and restore

Staging only ([ADR 0015](adr/0015-backups-with-pgbackrest.md)). What to do in an emergency is in [restore.md](runbooks/restore.md).

- **The log of changes** goes to the backups as soon as 16 MB are full, and at least every 60 s. That bounds what can be lost.
- **A full backup** is made every 24 h by a program of its own, `backup`. Every moment of the last 7 days can be restored; what is older is removed after the next backup.
- **A check** follows each backup and is repeated every hour. It fails if pgBackRest finds a changed or missing file, if a listed backup is gone, if the log has a gap, or if the database had damaged pages. pgBackRest's own `verify` reports the last three as "ok" or not at all, so [check.sql](../infra/docker/postgres/check.sql) compares the lists itself. It does not notice if one of the two copies of a backup's list of files is damaged; the backup can then still be restored.
- **The result** is one row in `relay.backup_state`, written by the administrator. The scheduler may only read it, through `backup_status`, and shows it as metrics.

**A restore** writes into a new volume, and refuses one that is not empty. All programs must be stopped: an old worker could hold a fence that the restored database gives out again. Before Relay starts, `after_restore` does two things in one transaction:

| Problem | What it does |
|---|---|
| A `NON_IDEMPOTENT` task may have run in the lost minutes, and now looks as if it had not | Pauses each run that still has one. A person decides. Attempts that were running end with `REVIEW_REQUIRED`, as after any lost worker |
| Somebody who signed out would be signed in again | Ends all sessions |

**What no restore can repair:** a run that was accepted in the lost minutes is gone. If its client sends it again, the same `idempotency-key` starts a new run, and the provider gets new keys. Schedules repeat what was due in that time. Access that was withdrawn in the lost minutes is back.
