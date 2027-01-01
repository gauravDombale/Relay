# What to do when an alert fires

One section for each [alert](../low-level-design.md#11-metrics-and-alerts). They are written for the local stack, because nothing else is deployed. Each was followed once on a separate stack with an injected failure; the [results](#followed-on-2026-12-30) are at the end.

**Accepted work is safe in all of these cases.** Relay keeps everything in PostgreSQL, so a program can always be stopped or started again. Do not edit rows by hand, except where a section says so, and never delete any.

## Before you start

Run this once in your terminal, in the project's folder. The commands below use it.

```sh
stack() { docker compose -f infra/compose.yaml --profile monitoring "$@"; }
sql() { stack exec -T postgres psql -U postgres -d relay -c "$1"; }
problems() { stack logs --no-log-prefix --since 15m "$1" | grep -E '"level":"(warn|error|fatal)"' | tail -"${2:-10}"; }
```

- Alerts are at `http://localhost:9090/alerts`, and the dashboard is at `http://localhost:3002`.
- If several alerts fire, begin with `RelayServiceDown`, then `RelaySchedulerStuck`, then the rest. The others are often only consequences.
- `sql` works as the database's superuser. It sees every workspace, so do not copy its output elsewhere.
- Most alerts end within 2 minutes after the repair. The section says so if one takes longer.

## RelayServiceDown

No program of the kind named in the label `job` answers. Without the API, nobody can start or see runs. Without workers or schedulers, accepted work waits.

**Look:** is the program stopped, or does it restart again and again?

```sh
stack ps --all api scheduler worker
problems api            # or scheduler, or worker
```

**Repair**

- *Stopped (`Exited`):* `stack start api`, or the program that is missing.
- *Restarting, with `invalid configuration` in the log:* the line lists each wrong setting. Correct it and start the stack again.
- *Running but `unhealthy`:* it probably cannot reach the database. See [RelaySchedulerStuck](#relayschedulerstuck).

## RelaySchedulerStuck

A scheduler answers, but has not finished a round of its work for more than 30 s. Lost attempts, retries, timeouts and schedules wait.

**Look:** does PostgreSQL answer? If it does, what is waiting for what?

```sh
stack ps --all postgres
stack exec -T postgres pg_isready -U postgres
problems scheduler 3
sql "SELECT pid, usename, state, now() - xact_start AS open_for, pg_blocking_pids(pid) AS waits_for,
       left(query, 60) AS query
     FROM pg_stat_activity WHERE datname = 'relay' AND state <> 'idle' ORDER BY xact_start"
```

**Repair**

- *PostgreSQL is stopped:* `stack start postgres`. The programs connect again by themselves.
- *PostgreSQL does not answer although it runs:* read `stack logs --tail 30 postgres`. A full disk is the usual reason. Make room, then `stack restart postgres`.
- *One session blocks the others:* see [RelayPoolBusy](#relaypoolbusy).

## RelaySchedulerLate

The scheduler works, but one kind of its work stays undone. The label `work` says which: `runs`, `leases`, `retries` or `schedules`.

**Look:** the log names the workspace and the item.

```sh
problems scheduler 5
```

**Repair**

- *`schedules`, with `cannot fire a schedule`:* look at the schedule from the log. If its cron expression or time zone cannot be read any more, open it in the console, under **Schedules**, and save it with correct values or disable it.

  ```sh
  sql "SELECT tenant_id, id, name, cron, time_zone, next_fire_at FROM relay.workflow_schedules
       WHERE next_fire_at < now() - interval '30 seconds' ORDER BY next_fire_at LIMIT 10"
  ```

- *`TEMPORARILY_UNAVAILABLE` for always the same workspace:* somebody holds its lock. See [RelayPoolBusy](#relaypoolbusy).
- *Many different items and no errors:* there is more work than one scheduler can do. Add a second one: `stack up --detach --no-deps --no-recreate --scale scheduler=2 scheduler`.

## RelayPassFailing

One kind of the scheduler's background work has failed every time for 5 minutes. The label `pass` says which: `schedules`, `reconciliation`, `retention` or `measurement`. Lost attempts and retries are not affected; they have an [alert of their own](#relayschedulerstuck).

**Look**

```sh
stack logs --no-log-prefix --since 15m scheduler | grep 'pass failed' | tail -3
```

**Repair:** the field `err.code` says what is wrong.

- *`42501` (permission denied) or `42883` (function missing):* the database and the program do not fit together. Run the migrations with `npm run db:migrate`. If that changes nothing, somebody has taken a permission away. The message names the function; give it back, and find out who changed it.

  ```sh
  sql "GRANT EXECUTE ON FUNCTION relay.<function> TO relay_scheduler"
  ```

- *`57014` (statement timeout):* the work has become too much for one call. This needs a change in Relay. Keep the log.

## RelayQueueOld

A task that could run has waited for more than 30 s. Tasks that wait for a limit of their own workspace do not count.

**Look:** which type waits, and does a running worker know it?

```sh
sql "SELECT k.handler_type, k.handler_version, count(*) AS waiting, now() - min(k.available_at) AS oldest,
       (SELECT count(*) FROM relay.worker_instances w
        WHERE w.state = 'RUNNING' AND w.last_seen_at > now() - interval '1 minute'
          AND (k.handler_type, k.handler_version) IN
            (SELECT * FROM unnest(w.handler_types, w.handler_versions))) AS workers
     FROM relay.task_runs k WHERE k.state = 'READY' AND k.claimable GROUP BY 1, 2 ORDER BY oldest DESC"
sql "SELECT id, state, slots, last_seen_at FROM relay.worker_instances ORDER BY last_seen_at DESC LIMIT 5"
```

**Repair**

- *`workers` is 0 for every type:* no worker runs. See [RelayServiceDown](#relayservicedown).
- *`workers` is 0 for one type only:* the workers are older than the workflow. Start a version of the worker that has this handler.
- *`workers` is above 0 and all places are taken:* see [RelayDispatchSlow](#relaydispatchslow).
- *`workers` is above 0 and places are free:* a session blocks the workspace whose tasks wait. See [RelayPoolBusy](#relaypoolbusy).

## RelayDispatchSlow

Tasks have waited for more than 2 s before they started, for 5 minutes. The workers have fewer places than the work needs.

**Look:** is every place taken, and by what?

```sh
sql "SELECT handler_type, count(*) AS running, min(attempt_deadline) AS first_deadline
     FROM relay.task_runs WHERE state = 'RUNNING' GROUP BY 1 ORDER BY 2 DESC"
sql "SELECT tenant_id, active_tasks, ready_tasks FROM relay.tenant_runtime
     WHERE ready_tasks > 0 ORDER BY ready_tasks DESC LIMIT 5"
```

**Repair**

- *The work is normal:* add workers. `RELAY_WORKERS=4 npm run dev:up:monitoring` replaces nothing that runs. Keep to the [connection budget](../architecture.md#connection-budget): 7 for each worker.
- *One workspace fills everything:* its limit of running tasks should be below the number of places. Lower `tenant_limits.max_active_tasks`; nothing that runs is stopped.
- *One type of task fills everything:* the workspace's admin can limit it in the console, under **Limits**.

This alert ends up to 6 minutes after the repair, because it looks at the last 5 minutes.

## RelayApiFailing

The API answers more than 5% of its requests with a status of 500 or more. Users see errors. A run is accepted only if they got a `202`, and a repeated request with the same key is safe.

**Look:** 503 means that the database is away or too much is waiting. 500 means a fault.

```sh
curl -s http://localhost:3000/health/ready; echo
problems api
```

**Repair**

- *`"database"` is not `ok`:* see [RelaySchedulerStuck](#relayschedulerstuck).
- *503 with `too much work is waiting`:* see [RelayQueueOld](#relayqueueold). It ends when the queue is shorter.
- *503 only for one workspace:* see [RelayPoolBusy](#relaypoolbusy).
- *500:* the log line has the `requestId`, the route and the error. If it began with a new version, go back to the previous one; the database stays as it is.

This alert ends up to 6 minutes after the repair.

## RelayAttemptsFailing

More than a quarter of all attempts fail.

**Look:** one type of task, or all of them?

```sh
sql "SELECT k.tenant_id, k.handler_type, k.handler_version, a.error ->> 'code' AS code, count(*) AS failed
     FROM relay.task_attempts a JOIN relay.task_runs k ON k.id = a.task_id
     WHERE a.finished_at > now() - interval '15 minutes' AND a.outcome <> 'SUCCEEDED'
     GROUP BY 1, 2, 3, 4 ORDER BY 5 DESC LIMIT 10"
```

**Repair**

- *One type, `TRANSIENT` or `RATE_LIMITED`:* its provider has trouble. Relay waits longer and longer between tries. If the provider needs relief, pause the runs, or limit the type under **Limits** in the console.
- *One workspace, `INVALID_INPUT` or similar:* the workflow is wrong. Its editors publish a corrected version. Stop its schedules until then.
- *All types:* something in the worker. Read `problems worker`.

**Afterwards:** the console's page **Failed tasks** lists what did not survive. Rerun it from there. A task with `REVIEW_REQUIRED` needs a person first: check at the provider whether the effect has happened.

This alert ends up to 6 minutes after the repair.

## RelayLeasesLost

Workers lost more than 3 attempts in 10 minutes. They were killed, froze, or could not reach the database. The scheduler has already handed the work to others.

**Look:** which, and why?

```sh
docker inspect --format '{{.Name}} restarts={{.RestartCount}} outOfMemory={{.State.OOMKilled}} since={{.State.StartedAt}}' $(stack ps --all --quiet worker)
problems worker
stack logs --no-log-prefix --since 15m scheduler | grep 'attempt recovered' | tail -5
```

**Repair**

- *Restarted, `outOfMemory=true`:* the tasks need more memory than the worker has. Set `WORKER_CONCURRENCY` lower or `mem_limit` higher, both in `infra/compose.yaml`.
- *Restarted for another reason:* the last lines before the restart say why: `stack logs --tail 50 worker`.
- *Not restarted, `heartbeat failed` in the log:* the worker could not reach the database. See [RelaySchedulerStuck](#relayschedulerstuck).

**Afterwards:** a lost task that must not be repeated has failed with `REVIEW_REQUIRED`. Look at **Failed tasks** in the console.

This alert ends 10 minutes after the last lost attempt.

## RelayInconsistent

A stored counter disagrees with the rows that it counts. **This is a bug in Relay**, or somebody has changed rows by hand. Limits may be applied wrongly, or a run may stand still. Nothing repairs itself.

**Look:** the log names the workspace, the problem and the run.

```sh
stack logs --no-log-prefix --since 15m scheduler | grep 'inconsistent state found' | tail -5
```

**Keep the evidence first.** The file holds everything of every workspace, so store it safely, outside the project.

```sh
stack exec -T postgres pg_dump -U postgres --format=custom relay > ~/relay-evidence.dump
```

**Repair**

- *`TENANT_COUNTERS`:* count again. Put in the workspace's ID from the log. The first statement takes the lock that every change needs, so nothing can come in between.

  ```sh
  sql "BEGIN;
    SELECT * FROM relay.tenant_runtime WHERE tenant_id = '<workspace>' FOR UPDATE;
    UPDATE relay.tenant_runtime t SET
      open_runs = (SELECT count(*) FROM relay.workflow_runs r
        WHERE r.tenant_id = t.tenant_id AND r.finished_at IS NULL),
      active_tasks = (SELECT count(*) FROM relay.task_runs k
        WHERE k.tenant_id = t.tenant_id AND k.state = 'RUNNING'),
      ready_tasks = (SELECT count(*) FROM relay.task_runs k
        WHERE k.tenant_id = t.tenant_id AND k.state = 'READY')
    WHERE t.tenant_id = '<workspace>' RETURNING *;
    COMMIT"
  sql "SELECT * FROM relay.find_inconsistencies('<workspace>')"
  ```

  The second command must return no rows.
- *Any other problem:* do not correct the run by hand. Cancel it in the console and start it again as a rerun. If it cannot be cancelled, leave it and correct Relay.

**Afterwards:** write a test that causes the problem, then correct the code. The alert ends 10 minutes after the last time that the problem was found.

## RelayScheduledRunsLost

A schedule had 10 runs waiting for a limit of its workspace, so newer ones were skipped. They will not be made up for.

**Look:** which schedule, and which limit?

```sh
sql "SELECT s.tenant_id, s.name, count(*) AS skipped, max(f.scheduled_at) AS last
     FROM relay.schedule_firings f JOIN relay.workflow_schedules s ON s.id = f.schedule_id
     WHERE f.reason = 'BACKLOG_FULL' AND f.created_at > now() - interval '1 hour' GROUP BY 1, 2"
sql "SELECT r.tenant_id, r.open_runs, l.max_open_runs, r.ready_tasks, l.max_ready_tasks,
       pg_size_pretty(r.run_bytes) AS stored, pg_size_pretty(l.max_stored_bytes) AS max_stored
     FROM relay.tenant_runtime r JOIN relay.tenant_limits l USING (tenant_id)
     ORDER BY r.open_runs::float / l.max_open_runs DESC LIMIT 5"
```

**Repair**

- *Open runs at the limit:* why do they not end? Paused runs count too. The workspace's people resume or cancel them in the console.
- *The work is real and more than planned:* raise the limit.

  ```sh
  sql "UPDATE relay.tenant_limits SET max_open_runs = 2000 WHERE tenant_id = '<workspace>'"
  ```

- *The schedule is too frequent for its workflow:* its editors change it, or set its overlap policy to skip.

The runs that wait then start within 10 s. **Afterwards:** ask the workspace whether a skipped run must be started by hand. The alert ends 10 minutes after the last skipped run.

## RelayPoolBusy

A program has used more than 80% of its database connections for 5 minutes. Requests soon have to wait, or already do.

**Look:** does one session hold up the others? A row with an old `open_for`, whose `pid` appears in `waits_for` of others, is the cause.

```sh
sql "SELECT pid, usename, state, now() - xact_start AS open_for, pg_blocking_pids(pid) AS waits_for,
       left(query, 60) AS query
     FROM pg_stat_activity WHERE datname = 'relay' AND state <> 'idle' ORDER BY xact_start"
```

**Repair**

- *Somebody's forgotten transaction, often by `postgres`:* end it. It is rolled back.

  ```sh
  sql "SELECT pg_terminate_backend(<pid>)"
  ```

- *No session is in the way, and all are busy:* there is more work than connections. Raise `DB_POOL_MAX` for this program, within the [connection budget](../architecture.md#connection-budget).

## RelayTracesLost

Traces did not reach the collector. Runs are not affected, and the lost traces cannot be recovered.

**Look**

```sh
stack ps --all collector tempo
stack logs --tail 5 collector
```

**Repair**

- *One of them is stopped:* `stack start collector tempo`.
- *`Refusing data` or `Exporting failed` in the log:* more traces than the store takes. Set `TRACE_SAMPLE_PERCENT` lower.

The alert ends 10 minutes after the last lost trace.

## RelayBackupDamaged

The last check found a backup, or a part of the log of changes, that cannot be restored. Relay itself works. Only staging has backups, so these three sections use its commands.

**Look:** what is damaged, and is another backup still good?

```sh
npm run staging:check-backups
```

**Repair:** make a new backup at once. It does not need anything from before.

```sh
npm run staging:backup
```

- Then remove the damaged one, or the alert stays until it is a week old. Its name is in the list above. pgBackRest refuses to remove the last one.

  ```sh
  docker exec relay-staging-backup-1 pgbackrest --stanza=relay expire --set <name>
  ```

- *`files of the log are missing`:* a moment in that gap cannot be restored. A backup that was made after it can.
- *`the database had damaged pages`:* the database itself is damaged, not the backup. Stop Relay, keep everything, and restore an older backup: [restore.md](restore.md).
- Find the cause. A disk that damages one file will damage others.

## RelayBackupOld

There is no good backup of the last 26 hours, or nobody has checked the backups for 3 hours.

**Look**

```sh
docker ps --all --filter name=relay-staging-backup
docker logs --tail 20 relay-staging-backup-1
```

**Repair**

- *The program is stopped:* `npm run staging:up` starts it again.
- *It says why it fails:* a full disk is the usual reason. Make room, then `npm run staging:backup`.
- *`backup and archive info files exist but do not match the database`:* the backups belong to another database. Do not delete them. See [restore.md](restore.md).

## RelayArchiveLate

The changes of the last minutes are only in the database, and not in the backups. Nothing is lost yet, and Relay goes on. PostgreSQL keeps what it could not archive, so the disk fills slowly.

**Look**

```sh
docker exec relay-staging-postgres-1 psql -U postgres -c "SELECT * FROM pg_stat_archiver"
docker logs --tail 20 relay-staging-postgres-1
```

**Repair**

- *`last_failed_time` is new:* the log says why. Usually the disk of the backups is full, or the key is missing.
- *No failure:* the command hangs. `docker restart relay-staging-postgres-1` interrupts Relay for some seconds, and nothing is lost.

PostgreSQL then tries again by itself, and the alert ends within a minute.

## Stopping and restarting safely

Every program finishes what it is doing when it is stopped. No run is lost, and a task that has time to finish is not repeated.

- `stack restart worker` stops a worker within 10 s: it takes no new tasks at once, gives running ones 8 s, and leaves the rest to the scheduler, which hands them out again after at most 30 s.
- The API refuses new connections at once and finishes the requests that it has. A client must repeat a request that got no answer, with the same `idempotency-key`.
- PostgreSQL can be restarted while everything runs. The programs answer 503 meanwhile, and connect again by themselves.

## Followed on 2026-12-30

Every alert was raised once in a real local stack, a copy with its own data and one worker. Each repair used only the commands above. Times are UTC.

| Alert | What was broken | Fired | Repair, as in its section | Ended |
|---|---|---|---|---|
| `RelayTracesLost` | Collector stopped | 13:35:32 | Collector started | 13:46:02 |
| `RelayInconsistent` | A counter raised by 3 in the database | 13:35:22 | Evidence kept, counters recounted | 13:45:12 |
| `RelaySchedulerLate` | A schedule with a time zone that does not exist | 13:37:42 | Found in the log, saved with a real one | 13:39:52 |
| `RelayPassFailing` | The right to one function withdrawn | 13:38:31 | Right given back | 13:40:32 |
| `RelayAttemptsFailing` | A provider that always fails | 13:40:52 | Task type found, provider repaired | 13:45:12 |
| `RelayLeasesLost` | A worker killed during its tasks | 13:42:51 | Cause found; Docker had restarted it, and its tasks were recovered | 13:52:42 |
| `RelayQueueOld` | More long tasks than one worker can take | 13:44:52 | Three workers added in 9 s; nothing that ran was replaced | 13:49:22 |
| `RelayDispatchSlow` | The same | 13:48:21 | The same | 13:54:12 |
| `RelayScheduledRunsLost` | A paused run in a workspace that may have one open run | 13:46:13 | Run resumed, limit raised; the 10 waiting runs started | 13:57:01 |
| `RelayApiFailing` | A forgotten transaction held the row of one workspace, while 20 clients started runs there | 13:50:12 | Session found and ended; no request was refused after that | 13:59:12 |
| `RelayPoolBusy` | The same | 13:54:12 | The same | 13:54:42 |
| `RelaySchedulerStuck` | PostgreSQL stopped | 13:56:51 | PostgreSQL started; everything connected again | 13:57:01 |
| `RelayServiceDown` | API, scheduler and workers stopped | 13:59:02 | Started again | 13:59:32 |

**What this changed here:** `npm run db:migrate` does not give a withdrawn right back, so that section now names the command that does. `RelayQueueOld` also fires when places are free but a session blocks a workspace, which its section did not say.

**What this does not prove:** the person who followed the runbooks also wrote them and knew what was broken. Somebody else may need longer, or miss something.
