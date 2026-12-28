-- Up Migration
-- Schedules start runs at the times of a cron expression. See docs/low-level-design.md.
GRANT CREATE ON SCHEMA relay TO relay_engine;

ALTER TABLE relay.tenant_limits ADD COLUMN max_schedules integer NOT NULL DEFAULT 100
  CHECK (max_schedules >= 0);

-- A schedule without a next time is disabled. The application calculates that time, because
-- PostgreSQL cannot read cron expressions. The database decides when the time has come.
CREATE TABLE relay.workflow_schedules (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  version_id uuid NOT NULL,
  cron text NOT NULL CHECK (length(cron) BETWEEN 9 AND 200),
  time_zone text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  misfire_policy text NOT NULL CHECK (misfire_policy IN ('FIRE_ONCE', 'SKIP')),
  overlap_policy text NOT NULL CHECK (overlap_policy IN ('SKIP', 'ALLOW')),
  next_fire_at timestamptz,
  -- When to try again to start the oldest firing that waits. Null if none does.
  backlog_retry_at timestamptz,
  -- No foreign key, so that retention can remove the run first.
  last_run_id uuid,
  -- Changes with every edit, but not with a firing.
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  -- Creating a schedule has no idempotency key. This stops a repeated request from adding another.
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id, version_id) REFERENCES relay.workflow_versions
);
CREATE INDEX workflow_schedules_due ON relay.workflow_schedules (next_fire_at)
  WHERE next_fire_at IS NOT NULL;
CREATE INDEX workflow_schedules_backlog ON relay.workflow_schedules (backlog_retry_at)
  WHERE backlog_retry_at IS NOT NULL;
CREATE INDEX workflow_schedules_history
  ON relay.workflow_schedules (tenant_id, created_at DESC, id DESC);

-- What happened at each time. The key makes a second firing for the same time impossible.
CREATE TABLE relay.schedule_firings (
  tenant_id uuid NOT NULL,
  schedule_id uuid NOT NULL,
  scheduled_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'STARTED', 'SKIPPED')),
  reason text CHECK (reason IN ('MISSED', 'OVERLAP', 'BACKLOG_FULL', 'DISABLED')),
  run_id uuid,
  -- The first of the times that were missed before this one, if there were any.
  missed_since timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, schedule_id, scheduled_at),
  FOREIGN KEY (tenant_id, schedule_id) REFERENCES relay.workflow_schedules ON DELETE CASCADE,
  CHECK ((status = 'SKIPPED') = (reason IS NOT NULL)),
  CHECK ((status = 'STARTED') = (run_id IS NOT NULL))
);
CREATE INDEX schedule_firings_pending
  ON relay.schedule_firings (tenant_id, schedule_id, scheduled_at) WHERE status = 'PENDING';

DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['workflow_schedules', 'schedule_firings'] LOOP
    EXECUTE format('ALTER TABLE relay.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY',
      v_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON relay.%I TO relay_api
         USING (tenant_id = (SELECT relay.current_tenant()))
         WITH CHECK (tenant_id = (SELECT relay.current_tenant()))', v_table);
    EXECUTE format(
      'CREATE POLICY engine_access ON relay.%I TO relay_engine USING (true) WITH CHECK (true)',
      v_table);
  END LOOP;
END $$;
GRANT SELECT, INSERT, DELETE ON relay.workflow_schedules TO relay_api;
GRANT UPDATE (name, version_id, cron, time_zone, input, misfire_policy, overlap_policy,
  next_fire_at, backlog_retry_at, revision, updated_at) ON relay.workflow_schedules TO relay_api;
GRANT SELECT, UPDATE (status, reason) ON relay.schedule_firings TO relay_api;
GRANT SELECT, UPDATE ON relay.workflow_schedules TO relay_engine;
GRANT SELECT, INSERT, UPDATE ON relay.schedule_firings TO relay_engine;

---------------------------------------------------------------- starting a run without a user

GRANT INSERT ON relay.workflow_runs, relay.task_runs, relay.task_edges TO relay_engine;
GRANT SELECT ON relay.tenant_storage TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.create_run TO relay_engine;

-- As in 0014, and now the engine can also start a run for a schedule, as the actor "system".
CREATE OR REPLACE FUNCTION relay.create_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_version uuid, p_input jsonb,
  p_source uuid, p_mode text, p_acknowledged text[]
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_operation text := CASE WHEN p_source IS NULL THEN 'run.start' ELSE 'run.rerun' END;
  v_run uuid := gen_random_uuid();
  v_known relay.idempotency_keys;
  v_version relay.workflow_versions;
  v_source relay.workflow_runs;
  v_imported text[] := '{}';
  v_runtime relay.tenant_runtime;
  v_limits relay.tenant_limits;
  v_now timestamptz;
  v_total integer;
  v_ready integer;
  v_max_active integer;
  v_input jsonb;
  v_bytes bigint;
BEGIN
  IF (p_source IS NULL) = (p_version IS NULL)
    OR (p_source IS NOT NULL AND (p_mode IS NULL OR p_mode NOT IN ('FULL', 'FROM_FAILED')
      OR p_acknowledged IS NULL)) THEN
    RAISE EXCEPTION 'a run starts from a version or from an earlier run' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant::text, true);

  IF p_actor_kind = 'system' THEN
    -- Only the engine may do this. It has checked the firing, whose key prevents a second run.
    IF current_user <> 'relay_engine' OR p_source IS NOT NULL THEN
      RAISE EXCEPTION 'not allowed to start runs' USING ERRCODE = 'RL003';
    END IF;
  ELSE
    -- Access may have been withdrawn since the request was authorized.
    IF NOT EXISTS (
      SELECT 1 FROM relay.memberships m
      WHERE p_actor_kind = 'user' AND m.tenant_id = p_tenant AND m.user_id = p_actor
        AND m.role = ANY (p_roles)
    ) AND NOT EXISTS (
      SELECT 1 FROM relay.api_tokens t
      WHERE p_actor_kind = 'token' AND t.tenant_id = p_tenant AND t.id = p_actor
        AND 'run:write' = ANY (t.scopes) AND t.revoked_at IS NULL
        AND t.expires_at > clock_timestamp()
    ) THEN
      RAISE EXCEPTION 'not allowed to start runs' USING ERRCODE = 'RL003';
    END IF;

    -- 1. Idempotency key. A simultaneous duplicate waits here until the first one commits.
    INSERT INTO relay.idempotency_keys
      (tenant_id, actor_id, operation, key, request_hash, run_id, expires_at)
    VALUES (p_tenant, p_actor, v_operation, p_key, p_request_hash, v_run,
      clock_timestamp() + interval '24 hours')
    ON CONFLICT DO NOTHING;
    IF NOT FOUND THEN
      SELECT * INTO STRICT v_known FROM relay.idempotency_keys k
      WHERE k.tenant_id = p_tenant AND k.actor_id = p_actor AND k.operation = v_operation
        AND k.key = p_key
      FOR UPDATE;
      IF v_known.expires_at > clock_timestamp() THEN
        IF v_known.request_hash <> p_request_hash THEN
          RAISE EXCEPTION 'the key was used for another request' USING ERRCODE = 'RL002';
        END IF;
        RETURN QUERY SELECT r.id, r.workflow_id, v.version_no, r.status, r.created_at, true
          FROM relay.workflow_runs r
          JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
          WHERE r.tenant_id = p_tenant AND r.id = v_known.run_id;
        RETURN;
      END IF;
      UPDATE relay.idempotency_keys k
      SET request_hash = p_request_hash, run_id = v_run,
          expires_at = clock_timestamp() + interval '24 hours'
      WHERE k.tenant_id = p_tenant AND k.actor_id = p_actor AND k.operation = v_operation
        AND k.key = p_key;
    END IF;
  END IF;

  -- A repeated request was answered above, because it adds nothing.
  IF relay.is_overloaded() THEN
    RAISE EXCEPTION 'too much work is waiting' USING ERRCODE = 'RL010';
  END IF;

  -- 2. Tenant. The counters cannot change until this transaction ends.
  SELECT * INTO STRICT v_runtime FROM relay.tenant_runtime t
  WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO STRICT v_limits FROM relay.tenant_limits l WHERE l.tenant_id = p_tenant;

  -- 3. The earlier run. Nothing of a finished run changes any more, so it needs no lock.
  IF p_source IS NOT NULL THEN
    SELECT * INTO v_source FROM relay.workflow_runs r
    WHERE r.tenant_id = p_tenant AND r.id = p_source;
    IF NOT FOUND THEN RAISE EXCEPTION 'no such run' USING ERRCODE = 'RL006'; END IF;
    IF v_source.finished_at IS NULL
      OR (p_mode = 'FROM_FAILED' AND v_source.status = 'SUCCEEDED') THEN
      RAISE EXCEPTION 'nothing to run again' USING ERRCODE = 'RL007';
    END IF;
    -- The caller has checked this and can explain it. Repeating a payment is bad enough to check
    -- it twice.
    IF EXISTS (
      SELECT 1 FROM relay.uncertain_tasks(p_tenant, p_source) u
      WHERE NOT coalesce(u.node_id = ANY (p_acknowledged), false)
    ) THEN
      RAISE EXCEPTION 'an effect may have happened' USING ERRCODE = 'RL008';
    END IF;
    IF p_mode = 'FROM_FAILED' THEN
      v_imported := ARRAY(SELECT k.node_id FROM relay.task_runs k
        WHERE k.tenant_id = p_tenant AND k.run_id = p_source AND k.state = 'SUCCEEDED');
    END IF;
  END IF;
  SELECT * INTO STRICT v_version FROM relay.workflow_versions v
  WHERE v.tenant_id = p_tenant AND v.id = coalesce(v_source.version_id, p_version);

  v_max_active := (v_version.definition ->> 'maxActiveTasks')::integer;

  -- A task is ready if it is not imported and does not wait for one that is not imported either.
  SELECT count(*), count(*) FILTER (WHERE n ->> 'id' <> ALL (v_imported) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements_text(n -> 'dependsOn') p WHERE p <> ALL (v_imported)))
  INTO v_total, v_ready FROM jsonb_array_elements(v_version.definition -> 'nodes') n;
  IF v_runtime.open_runs >= v_limits.max_open_runs
    OR v_runtime.ready_tasks + v_ready > v_limits.max_ready_tasks THEN
    RAISE EXCEPTION 'tenant quota reached' USING ERRCODE = 'RL001';
  END IF;
  v_input := coalesce(v_source.input, p_input);
  v_bytes := octet_length(v_input::text) + v_total * 4096 + (
    SELECT coalesce(sum(octet_length(k.output::text)), 0) FROM relay.task_runs k
    WHERE k.tenant_id = p_tenant AND k.run_id = p_source AND k.node_id = ANY (v_imported));
  IF v_runtime.run_bytes + v_bytes + coalesce((
    SELECT s.definition_bytes FROM relay.tenant_storage s WHERE s.tenant_id = p_tenant), 0)
    > v_limits.max_stored_bytes THEN
    RAISE EXCEPTION 'storage limit reached' USING ERRCODE = 'RL009';
  END IF;

  -- 4. The run and its whole graph.
  v_now := clock_timestamp();
  INSERT INTO relay.workflow_runs (tenant_id, id, workflow_id, version_id, input, total,
    unfinished, succeeded, ready, next_event_seq, created_at, deadline_at, rerun_of, rerun_mode,
    max_active)
  VALUES (p_tenant, v_run, v_version.workflow_id, v_version.id, v_input,
    v_total, v_total - cardinality(v_imported), cardinality(v_imported), v_ready,
    2 + cardinality(v_imported), v_now,
    v_now + (v_version.definition ->> 'runTimeoutMs')::bigint * interval '1 millisecond',
    p_source, p_mode, v_max_active);

  INSERT INTO relay.task_runs (tenant_id, run_id, node_id, node_index, handler_type,
    handler_version, effect_class, state, pending_parents, available_at, max_attempts, timeout_ms,
    imported, output, finished_at, claimable)
  SELECT p_tenant, v_run, n ->> 'id', position - 1, n ->> 'type',
    (n ->> 'handlerVersion')::integer, n ->> 'effectClass',
    CASE WHEN old.id IS NOT NULL THEN 'SUCCEEDED' WHEN waits.parents = 0 THEN 'READY'
      ELSE 'BLOCKED' END,
    waits.parents, v_now, (n #>> '{retry,maxAttempts}')::integer, (n ->> 'timeoutMs')::integer,
    old.id IS NOT NULL, old.output, CASE WHEN old.id IS NOT NULL THEN v_now END,
    -- Of the tasks that are ready at once, only as many as may run together. See admit_tasks.
    coalesce(count(*) FILTER (WHERE old.id IS NULL AND waits.parents = 0)
      OVER (ORDER BY position) <= v_max_active, true)
  FROM jsonb_array_elements(v_version.definition -> 'nodes') WITH ORDINALITY AS nodes (n, position)
  CROSS JOIN LATERAL (
    SELECT count(*)::integer AS parents FROM jsonb_array_elements_text(n -> 'dependsOn') p
    WHERE p <> ALL (v_imported)) AS waits
  LEFT JOIN relay.task_runs old ON old.tenant_id = p_tenant AND old.run_id = p_source
    AND old.node_id = n ->> 'id' AND old.node_id = ANY (v_imported);

  INSERT INTO relay.task_edges (tenant_id, run_id, parent_task_id, child_task_id)
  SELECT p_tenant, v_run, parent.id, child.id
  FROM jsonb_array_elements(v_version.definition -> 'nodes') n
  CROSS JOIN jsonb_array_elements_text(n -> 'dependsOn') AS parent_node
  JOIN relay.task_runs child ON child.tenant_id = p_tenant AND child.run_id = v_run
    AND child.node_id = n ->> 'id'
  JOIN relay.task_runs parent ON parent.tenant_id = p_tenant AND parent.run_id = v_run
    AND parent.node_id = parent_node;

  INSERT INTO relay.run_events (tenant_id, run_id, seq, type, payload, at)
  VALUES (p_tenant, v_run, 1, 'RUN_CREATED', jsonb_strip_nulls(jsonb_build_object(
    'version', v_version.version_no, 'total', v_total, 'ready', v_ready, 'rerunOf', p_source,
    'mode', p_mode)), v_now);
  INSERT INTO relay.run_events (tenant_id, run_id, seq, type, payload, at)
  SELECT p_tenant, v_run, 1 + row_number() OVER (ORDER BY k.node_index), 'TASK_IMPORTED',
    jsonb_build_object('taskId', k.id, 'nodeId', k.node_id), v_now
  FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.run_id = v_run AND k.imported;
  UPDATE relay.tenant_runtime t
  SET open_runs = open_runs + 1, ready_tasks = ready_tasks + v_ready,
      run_bytes = run_bytes + v_bytes
  WHERE t.tenant_id = p_tenant;
  INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
    resource_id, outcome, request_id, details)
  VALUES (p_tenant, p_actor_kind, p_actor, v_operation, 'run', v_run::text, 'ALLOWED',
    p_request_id, jsonb_strip_nulls(jsonb_build_object('versionId', v_version.id,
      'rerunOf', p_source, 'mode', p_mode, 'acknowledged', to_jsonb(p_acknowledged))));

  RETURN QUERY SELECT v_run, v_version.workflow_id, v_version.version_no, 'QUEUED', v_now, false;
END $$;

---------------------------------------------------------------- firing

-- Schedules whose time has come, the longest overdue first. `now_ms` is the database's clock,
-- which the caller uses to find missed times.
CREATE FUNCTION relay.due_schedules(p_limit integer) RETURNS TABLE (
  tenant_id uuid, id uuid, revision integer, cron text, time_zone text, misfire_policy text,
  due_ms double precision, now_ms double precision
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.tenant_id, s.id, s.revision, s.cron, s.time_zone, s.misfire_policy,
    extract(epoch FROM s.next_fire_at)::double precision * 1000,
    floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision
  FROM relay.workflow_schedules s WHERE s.next_fire_at <= clock_timestamp()
  ORDER BY s.next_fire_at, s.id LIMIT least(p_limit, 100)
$$;

-- Tries to start the run of a stored firing. The caller has locked the schedule, so the lock order
-- stays schedule, tenant, run. Returns STARTED, OVERLAP or, if a limit refuses the run, PENDING.
CREATE FUNCTION relay.start_firing(
  p_schedule relay.workflow_schedules, p_scheduled_at timestamptz
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_run uuid;
BEGIN
  IF p_schedule.overlap_policy = 'SKIP' AND EXISTS (
    SELECT 1 FROM relay.workflow_runs r WHERE r.tenant_id = p_schedule.tenant_id
      AND r.id = p_schedule.last_run_id AND r.finished_at IS NULL) THEN
    UPDATE relay.schedule_firings f SET status = 'SKIPPED', reason = 'OVERLAP'
    WHERE f.tenant_id = p_schedule.tenant_id AND f.schedule_id = p_schedule.id
      AND f.scheduled_at = p_scheduled_at;
    RETURN 'OVERLAP';
  END IF;
  BEGIN
    SELECT c.run_id INTO STRICT v_run FROM relay.create_run(p_schedule.tenant_id, 'system', NULL,
      NULL, 'schedule:' || p_schedule.id, NULL, NULL, p_schedule.version_id, p_schedule.input,
      NULL, NULL, NULL) c;
  EXCEPTION WHEN SQLSTATE 'RL001' OR SQLSTATE 'RL009' OR SQLSTATE 'RL010' THEN
    RETURN 'PENDING';
  END;
  UPDATE relay.schedule_firings f SET status = 'STARTED', run_id = v_run
  WHERE f.tenant_id = p_schedule.tenant_id AND f.schedule_id = p_schedule.id
    AND f.scheduled_at = p_scheduled_at;
  UPDATE relay.workflow_schedules s SET last_run_id = v_run
  WHERE s.tenant_id = p_schedule.tenant_id AND s.id = p_schedule.id;
  RETURN 'STARTED';
END $$;
GRANT EXECUTE ON FUNCTION relay.start_firing TO relay_engine;

-- Records what happens at one due time, starts its run and moves the schedule to its next time.
-- Without p_fire_at, every due time was missed and is skipped. Returns null, and changes nothing,
-- if another scheduler was first or somebody has edited the schedule.
CREATE FUNCTION relay.fire_schedule(
  p_tenant uuid, p_schedule uuid, p_revision integer, p_due timestamptz, p_fire_at timestamptz,
  p_next_at timestamptz
) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_schedule relay.workflow_schedules;
  v_now timestamptz;
  v_waiting integer;
  v_result text;
BEGIN
  SELECT * INTO v_schedule FROM relay.workflow_schedules s
  WHERE s.tenant_id = p_tenant AND s.id = p_schedule FOR UPDATE SKIP LOCKED;
  IF NOT FOUND OR v_schedule.revision <> p_revision
    OR v_schedule.next_fire_at IS DISTINCT FROM p_due THEN
    RETURN NULL;
  END IF;
  v_now := clock_timestamp();
  IF p_due > v_now OR p_fire_at < p_due OR p_fire_at > v_now
    OR p_next_at IS NULL OR p_next_at <= greatest(p_due, p_fire_at) THEN
    RAISE EXCEPTION 'these times do not fit the schedule' USING ERRCODE = '22023';
  END IF;

  -- Firings start in the order of their times, so a new one waits behind those that wait.
  SELECT count(*) INTO v_waiting FROM relay.schedule_firings f
  WHERE f.tenant_id = p_tenant AND f.schedule_id = p_schedule AND f.status = 'PENDING';
  v_result := CASE WHEN p_fire_at IS NULL THEN 'MISSED' WHEN v_waiting >= 10 THEN 'BACKLOG_FULL'
    ELSE 'PENDING' END;
  INSERT INTO relay.schedule_firings
    (tenant_id, schedule_id, scheduled_at, status, reason, missed_since)
  VALUES (p_tenant, p_schedule, coalesce(p_fire_at, p_due),
    CASE v_result WHEN 'PENDING' THEN 'PENDING' ELSE 'SKIPPED' END, nullif(v_result, 'PENDING'),
    CASE WHEN p_fire_at IS DISTINCT FROM p_due THEN p_due END)
  ON CONFLICT DO NOTHING; -- Only possible if the database's clock was set back.
  IF NOT FOUND THEN
    v_result := NULL;
  ELSIF v_result = 'PENDING' AND v_waiting = 0 THEN
    v_result := relay.start_firing(v_schedule, p_fire_at);
  END IF;
  UPDATE relay.workflow_schedules s
  SET next_fire_at = p_next_at, backlog_retry_at = CASE WHEN v_result = 'PENDING'
    THEN coalesce(s.backlog_retry_at, v_now + interval '10 seconds') ELSE s.backlog_retry_at END
  WHERE s.tenant_id = p_tenant AND s.id = p_schedule;
  RETURN v_result;
END $$;

-- Schedules with a firing that waits, and that are to be tried again now.
CREATE FUNCTION relay.schedules_with_backlog(p_limit integer)
  RETURNS TABLE (tenant_id uuid, id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.tenant_id, s.id FROM relay.workflow_schedules s
  WHERE s.backlog_retry_at <= clock_timestamp()
  ORDER BY s.backlog_retry_at, s.id LIMIT least(p_limit, 100)
$$;

-- Tries the oldest firing that waits. If it still cannot start, the next try is 10 seconds later,
-- so that tenants without room do not keep others from their turn. Returns null if there was
-- nothing to do.
CREATE FUNCTION relay.retry_firing(p_tenant uuid, p_schedule uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_schedule relay.workflow_schedules;
  v_at timestamptz;
  v_result text;
BEGIN
  SELECT * INTO v_schedule FROM relay.workflow_schedules s
  WHERE s.tenant_id = p_tenant AND s.id = p_schedule AND s.backlog_retry_at <= clock_timestamp()
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT min(f.scheduled_at) INTO v_at FROM relay.schedule_firings f
  WHERE f.tenant_id = p_tenant AND f.schedule_id = p_schedule AND f.status = 'PENDING';
  IF v_at IS NOT NULL THEN v_result := relay.start_firing(v_schedule, v_at); END IF;
  UPDATE relay.workflow_schedules s SET backlog_retry_at = CASE
    WHEN v_result = 'PENDING' THEN clock_timestamp() + interval '10 seconds'
    WHEN EXISTS (SELECT 1 FROM relay.schedule_firings f WHERE f.tenant_id = p_tenant
      AND f.schedule_id = p_schedule AND f.status = 'PENDING') THEN clock_timestamp() END
  WHERE s.tenant_id = p_tenant AND s.id = p_schedule;
  RETURN v_result;
END $$;

ALTER FUNCTION relay.due_schedules OWNER TO relay_engine;
ALTER FUNCTION relay.fire_schedule OWNER TO relay_engine;
ALTER FUNCTION relay.schedules_with_backlog OWNER TO relay_engine;
ALTER FUNCTION relay.retry_firing OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.due_schedules, relay.fire_schedule, relay.schedules_with_backlog,
  relay.retry_firing TO relay_scheduler;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
