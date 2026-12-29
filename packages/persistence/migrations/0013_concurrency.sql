-- Up Migration
-- Limits on how much runs at the same time: per run, and per task type of a tenant.
-- See docs/low-level-design.md, section 4.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- From the published version. NULL means that only the tenant's limits apply.
ALTER TABLE relay.workflow_runs
  ADD COLUMN max_active integer CHECK (max_active > 0),
  ADD CONSTRAINT active_within_limit CHECK (active <= max_active);

-- Set by the tenant's owners, for example to protect a provider. No row means no limit.
CREATE TABLE relay.task_type_limits (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  handler_type text NOT NULL CHECK (length(handler_type) BETWEEN 1 AND 100),
  max_active integer NOT NULL CHECK (max_active BETWEEN 1 AND 10000),
  PRIMARY KEY (tenant_id, handler_type)
);
ALTER TABLE relay.task_type_limits ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON relay.task_type_limits TO relay_api
  USING (tenant_id = (SELECT relay.current_tenant()))
  WITH CHECK (tenant_id = (SELECT relay.current_tenant()));
CREATE POLICY engine_access ON relay.task_type_limits TO relay_engine
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE (max_active), DELETE ON relay.task_type_limits TO relay_api;
GRANT SELECT ON relay.task_type_limits TO relay_engine;

-- By type, so that a claim never reads past tasks that it may not take.
CREATE INDEX task_runs_ready_by_type
  ON relay.task_runs (tenant_id, handler_type, handler_version, available_at, id)
  WHERE state = 'READY' AND claimable;
DROP INDEX relay.task_runs_ready;
CREATE INDEX task_runs_running_by_type ON relay.task_runs (tenant_id, handler_type)
  WHERE state = 'RUNNING';

-- Lets the oldest ready tasks of a run through, as many as may still start. The others stay out of
-- the ready index, so claims do not have to read past them. At any time, running and admitted tasks
-- together fill the run's limit, or no ready task is held back. So a claim needs no check of its
-- own, and every end of an attempt admits the next task.
--
-- The caller holds the locks on the tenant and the run, and has updated the run's counters.
CREATE FUNCTION relay.admit_tasks(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE sql SET search_path = pg_catalog, pg_temp AS $$
  UPDATE relay.task_runs k SET claimable = true
  WHERE k.tenant_id = p_tenant AND k.id IN (
    SELECT held.id FROM relay.task_runs held
    WHERE held.tenant_id = p_tenant AND held.run_id = p_run AND held.state = 'READY'
      AND NOT held.claimable
    ORDER BY held.available_at, held.node_index
    LIMIT coalesce((
      SELECT greatest(0, r.max_active - r.active - (
        SELECT count(*) FROM relay.task_runs a WHERE a.tenant_id = p_tenant AND a.run_id = p_run
          AND a.state = 'READY' AND a.claimable))
      FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run
        AND r.max_active IS NOT NULL AND r.status IN ('QUEUED', 'RUNNING')), 0))
$$;
GRANT EXECUTE ON FUNCTION relay.admit_tasks TO relay_engine;

-- As in 0012, and now also with the run's own limit.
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
BEGIN
  IF (p_source IS NULL) = (p_version IS NULL)
    OR (p_source IS NOT NULL AND (p_mode IS NULL OR p_mode NOT IN ('FULL', 'FROM_FAILED')
      OR p_acknowledged IS NULL)) THEN
    RAISE EXCEPTION 'a run starts from a version or from an earlier run' USING ERRCODE = '22023';
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant::text, true);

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

  -- 4. The run and its whole graph.
  v_now := clock_timestamp();
  INSERT INTO relay.workflow_runs (tenant_id, id, workflow_id, version_id, input, total,
    unfinished, succeeded, ready, next_event_seq, created_at, deadline_at, rerun_of, rerun_mode,
    max_active)
  VALUES (p_tenant, v_run, v_version.workflow_id, v_version.id, coalesce(v_source.input, p_input),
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
  SET open_runs = open_runs + 1, ready_tasks = ready_tasks + v_ready
  WHERE t.tenant_id = p_tenant;
  INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
    resource_id, outcome, request_id, details)
  VALUES (p_tenant, p_actor_kind, p_actor, v_operation, 'run', v_run::text, 'ALLOWED',
    p_request_id, jsonb_strip_nulls(jsonb_build_object('versionId', v_version.id,
      'rerunOf', p_source, 'mode', p_mode, 'acknowledged', to_jsonb(p_acknowledged))));

  RETURN QUERY SELECT v_run, v_version.workflow_id, v_version.version_no, 'QUEUED', v_now, false;
END $$;

-- As in 0005, and now also with limits per type.
CREATE OR REPLACE FUNCTION relay.claim_tasks(
  p_worker uuid, p_types text[], p_versions integer[], p_slots integer, p_lease_ms integer
) RETURNS TABLE (
  tenant_id uuid, run_id uuid, task_id uuid, node_id text, handler_type text,
  handler_version integer, effect_class text, attempt integer, fence bigint,
  lease_ms double precision, deadline_ms double precision
)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_candidates uuid[];
  v_runtime relay.tenant_runtime;
  v_allowed integer;
  v_tasks uuid[];
  v_run record;
  v_now timestamptz;
BEGIN
  IF p_slots < 1 OR p_lease_ms NOT BETWEEN 100 AND 300000 OR p_worker IS NULL THEN
    RAISE EXCEPTION 'invalid claim' USING ERRCODE = '22023';
  END IF;

  -- 1. Tenants with work that this worker may start now, the one that has waited longest first. A
  -- tenant whose work is held back by a limit must not stand in front of the others. Read without
  -- locks, so everything is checked again below.
  v_candidates := ARRAY(
    SELECT t.tenant_id FROM relay.tenant_runtime t
    JOIN relay.tenant_limits l ON l.tenant_id = t.tenant_id
    WHERE t.ready_tasks > 0 AND t.active_tasks < l.max_active_tasks AND EXISTS (
      SELECT 1 FROM unnest(p_types, p_versions) AS h (type, version)
      WHERE EXISTS (
        SELECT 1 FROM relay.task_runs k
        WHERE k.tenant_id = t.tenant_id AND k.state = 'READY' AND k.claimable
          AND k.handler_type = h.type AND k.handler_version = h.version
      ) AND NOT EXISTS (
        SELECT 1 FROM relay.task_type_limits c
        WHERE c.tenant_id = t.tenant_id AND c.handler_type = h.type AND c.max_active <= (
          SELECT count(*) FROM relay.task_runs k
          WHERE k.tenant_id = t.tenant_id AND k.handler_type = h.type AND k.state = 'RUNNING')))
    ORDER BY t.last_claimed_at, t.tenant_id LIMIT 8);

  -- 2. One tenant only, so no transaction ever holds two tenant locks.
  SELECT * INTO v_runtime FROM relay.tenant_runtime t WHERE t.tenant_id = ANY (v_candidates)
  ORDER BY t.last_claimed_at, t.tenant_id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    -- All are busy. Wait for the first; lock_timeout limits this.
    SELECT * INTO v_runtime FROM relay.tenant_runtime t WHERE t.tenant_id = v_candidates[1]
    FOR UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;

  -- 3. The lock makes the counters exact, and nothing else starts a task of this tenant, so no limit
  -- can be exceeded. A run's own limit needs no check here: see admit_tasks.
  SELECT least(p_slots, 10, l.max_active_tasks - v_runtime.active_tasks) INTO STRICT v_allowed
  FROM relay.tenant_limits l WHERE l.tenant_id = v_runtime.tenant_id;
  IF v_allowed < 1 THEN RETURN; END IF;
  v_tasks := ARRAY(
    SELECT found.id FROM (
      SELECT k.id, k.available_at, h.max_active, h.active,
        row_number() OVER (PARTITION BY h.type ORDER BY k.available_at, k.id) AS place
      FROM (
        SELECT DISTINCT s.type, s.version, c.max_active, CASE WHEN c.max_active IS NOT NULL THEN (
          SELECT count(*) FROM relay.task_runs k WHERE k.tenant_id = v_runtime.tenant_id
            AND k.handler_type = s.type AND k.state = 'RUNNING') END AS active
        FROM unnest(p_types, p_versions) AS s (type, version)
        LEFT JOIN relay.task_type_limits c
          ON c.tenant_id = v_runtime.tenant_id AND c.handler_type = s.type
      ) AS h
      -- A few of each type, so a long queue of one type costs nothing extra.
      CROSS JOIN LATERAL (
        SELECT k.id, k.available_at FROM relay.task_runs k
        WHERE k.tenant_id = v_runtime.tenant_id AND k.state = 'READY' AND k.claimable
          AND k.handler_type = h.type AND k.handler_version = h.version
        ORDER BY k.available_at, k.id LIMIT v_allowed) AS k
    ) AS found
    WHERE found.max_active IS NULL OR found.active + found.place <= found.max_active
    ORDER BY found.available_at, found.id LIMIT v_allowed);
  IF cardinality(v_tasks) = 0 THEN RETURN; END IF;

  -- 4. Runs by ID, then tasks by ID. Nothing else changes a READY task without the tenant lock.
  PERFORM 1 FROM relay.workflow_runs r WHERE r.tenant_id = v_runtime.tenant_id AND r.id IN (
    SELECT k.run_id FROM relay.task_runs k
    WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks))
  ORDER BY r.id FOR UPDATE;
  v_tasks := ARRAY(
    SELECT k.id FROM relay.task_runs k
    JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
    WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks) AND k.state = 'READY'
      AND r.status IN ('QUEUED', 'RUNNING')
    ORDER BY k.id FOR UPDATE OF k);
  IF cardinality(v_tasks) = 0 THEN RETURN; END IF;
  v_now := clock_timestamp();

  -- 5. The attempt, with a new fence that makes every older attempt stale.
  UPDATE relay.task_runs k
  SET state = 'RUNNING', attempt_count = k.attempt_count + 1, fence = k.fence + 1,
      lease_owner = p_worker, attempt_deadline = v_now + k.timeout_ms * interval '1 millisecond',
      lease_expires_at = v_now + least(k.timeout_ms, p_lease_ms) * interval '1 millisecond'
  WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks);
  INSERT INTO relay.task_attempts
    (tenant_id, task_id, attempt_no, run_id, fence, worker_id, started_at)
  SELECT k.tenant_id, k.id, k.attempt_count, k.run_id, k.fence, p_worker, v_now
  FROM relay.task_runs k WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks);

  -- 6. Runs, events and counters.
  FOR v_run IN
    SELECT r.id, r.status, count(*)::integer AS claimed, jsonb_agg(jsonb_build_object(
      'type', 'TASK_STARTED', 'payload', jsonb_build_object('taskId', k.id, 'nodeId', k.node_id,
        'attempt', k.attempt_count, 'workerId', p_worker)) ORDER BY k.node_index) AS events
    FROM relay.task_runs k
    JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
    WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks)
    GROUP BY r.id, r.status ORDER BY r.id
  LOOP
    PERFORM relay.append_events(v_runtime.tenant_id, v_run.id,
      CASE WHEN v_run.status = 'QUEUED'
        THEN '[{"type": "RUN_STARTED", "payload": {}}]'::jsonb ELSE '[]'::jsonb
      END || v_run.events, v_now);
    UPDATE relay.workflow_runs r
    SET status = 'RUNNING', started_at = coalesce(r.started_at, v_now),
        ready = r.ready - v_run.claimed, active = r.active + v_run.claimed
    WHERE r.tenant_id = v_runtime.tenant_id AND r.id = v_run.id;
  END LOOP;
  UPDATE relay.tenant_runtime t
  SET ready_tasks = t.ready_tasks - cardinality(v_tasks),
      active_tasks = t.active_tasks + cardinality(v_tasks), last_claimed_at = v_now
  WHERE t.tenant_id = v_runtime.tenant_id;

  -- Durations, not times, so the worker's own clock does not need to agree with ours.
  RETURN QUERY SELECT k.tenant_id, k.run_id, k.id, k.node_id, k.handler_type, k.handler_version,
    k.effect_class, k.attempt_count, k.fence, least(k.timeout_ms, p_lease_ms)::double precision,
    k.timeout_ms::double precision
  FROM relay.task_runs k WHERE k.tenant_id = v_runtime.tenant_id AND k.id = ANY (v_tasks)
  ORDER BY k.available_at, k.id;
END $$;

-- As in 0006, and now admits the next task of a run with a limit.
CREATE OR REPLACE FUNCTION relay.settle_attempt(
  p_run relay.workflow_runs, p_task relay.task_runs, p_outcome text, p_next text,
  p_output jsonb, p_error jsonb, p_delay_ms integer, p_now timestamptz
) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_next text := p_next;
  v_outcome text := p_outcome;
  v_error jsonb := p_error;
  v_events jsonb;
  v_ready integer := 0;
  v_skipped integer := 0;
  v_settled integer;
  v_unfinished integer;
  v_failed integer;
  v_status text;
  v_names jsonb;
BEGIN
  IF p_run.status NOT IN ('RUNNING', 'PAUSED', 'CANCELLING') THEN
    RAISE EXCEPTION 'run % is % but has a running task', p_run.id, p_run.status
      USING ERRCODE = 'RL005';
  END IF;
  IF p_run.status = 'CANCELLING' THEN
    v_next := 'CANCELLED'; -- Cancel was first, so the result is discarded.
    IF v_outcome IN ('SUCCEEDED', 'FAILED') THEN v_outcome := 'CANCELLED'; END IF;
  ELSIF v_next = 'RETRY_WAIT' THEN
    IF p_task.effect_class = 'NON_IDEMPOTENT'
      AND NOT coalesce((p_error ->> 'effectNotPerformed')::boolean, false) THEN
      v_next := 'FAILED';
      v_error := p_error || '{"code": "REVIEW_REQUIRED"}';
    ELSIF p_task.attempt_count >= p_task.max_attempts THEN
      v_next := 'FAILED';
    END IF;
  END IF;

  UPDATE relay.task_attempts a SET finished_at = p_now, outcome = v_outcome, error = v_error
  WHERE a.tenant_id = p_task.tenant_id AND a.task_id = p_task.id
    AND a.attempt_no = p_task.attempt_count;
  UPDATE relay.task_runs k
  SET state = v_next, lease_owner = NULL, lease_expires_at = NULL, attempt_deadline = NULL,
      output = CASE WHEN v_next = 'SUCCEEDED' THEN p_output END,
      error = CASE WHEN v_next = 'SUCCEEDED' THEN NULL ELSE v_error END,
      available_at = CASE WHEN v_next = 'RETRY_WAIT'
        THEN p_now + p_delay_ms * interval '1 millisecond' ELSE k.available_at END,
      finished_at = CASE WHEN v_next = 'RETRY_WAIT' THEN NULL ELSE p_now END
  WHERE k.tenant_id = p_task.tenant_id AND k.id = p_task.id;
  v_events := jsonb_build_array(jsonb_build_object(
    'type', CASE v_next WHEN 'RETRY_WAIT' THEN 'TASK_RETRY_SCHEDULED' ELSE 'TASK_' || v_next END,
    'payload', jsonb_strip_nulls(jsonb_build_object('taskId', p_task.id, 'nodeId', p_task.node_id,
      'attempt', p_task.attempt_count, 'outcome', v_outcome, 'code', v_error -> 'code',
      'delayMs', CASE WHEN v_next = 'RETRY_WAIT' THEN p_delay_ms END))));

  IF v_next = 'SUCCEEDED' THEN
    -- Children by ID. The run's lock means that two parents cannot do this at the same time.
    PERFORM 1 FROM relay.task_runs c JOIN relay.task_edges e
      ON e.tenant_id = c.tenant_id AND e.child_task_id = c.id
    WHERE e.tenant_id = p_task.tenant_id AND e.run_id = p_task.run_id
      AND e.parent_task_id = p_task.id
    ORDER BY c.id FOR UPDATE OF c;
    WITH changed AS (
      UPDATE relay.task_runs c
      SET pending_parents = c.pending_parents - 1,
          state = CASE WHEN c.pending_parents = 1 THEN 'READY' ELSE c.state END,
          available_at = p_now, claimable = p_run.status <> 'PAUSED' AND p_run.max_active IS NULL
      FROM relay.task_edges e
      WHERE e.tenant_id = p_task.tenant_id AND e.run_id = p_task.run_id
        AND e.parent_task_id = p_task.id AND c.tenant_id = e.tenant_id AND c.id = e.child_task_id
        AND c.state = 'BLOCKED'
      RETURNING c.id, c.node_id, c.node_index, c.state
    )
    SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('type', 'TASK_READY', 'payload',
      jsonb_build_object('taskId', id, 'nodeId', node_id)) ORDER BY node_index), '[]')
    INTO v_ready, v_names FROM changed WHERE state = 'READY';
    v_events := v_events || v_names;
  ELSIF v_next = 'FAILED' THEN
    -- Everything that depends on this task, directly or not, can no longer run.
    WITH RECURSIVE below (id) AS (
      SELECT e.child_task_id FROM relay.task_edges e
      WHERE e.tenant_id = p_task.tenant_id AND e.run_id = p_task.run_id
        AND e.parent_task_id = p_task.id
      UNION
      SELECT e.child_task_id FROM below b JOIN relay.task_edges e
        ON e.tenant_id = p_task.tenant_id AND e.run_id = p_task.run_id AND e.parent_task_id = b.id
    ), locked AS (
      SELECT k.id FROM relay.task_runs k
      WHERE k.tenant_id = p_task.tenant_id AND k.id IN (SELECT id FROM below)
        AND k.state = 'BLOCKED'
      ORDER BY k.id FOR UPDATE
    ), changed AS (
      UPDATE relay.task_runs k SET state = 'SKIPPED', finished_at = p_now
      FROM locked WHERE k.tenant_id = p_task.tenant_id AND k.id = locked.id
      RETURNING k.id, k.node_id, k.node_index
    )
    SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('type', 'TASK_SKIPPED', 'payload',
      jsonb_build_object('taskId', id, 'nodeId', node_id)) ORDER BY node_index), '[]')
    INTO v_skipped, v_names FROM changed;
    v_events := v_events || v_names;
  END IF;

  v_settled := CASE WHEN v_next = 'RETRY_WAIT' THEN 0 ELSE 1 END + v_skipped;
  v_unfinished := p_run.unfinished - v_settled;
  v_failed := p_run.failed + (v_next = 'FAILED')::integer;
  v_status := CASE
    WHEN v_unfinished > 0 THEN p_run.status
    WHEN p_run.status = 'CANCELLING' THEN 'CANCELLED'
    WHEN v_failed > 0 THEN 'FAILED'
    ELSE 'SUCCEEDED'
  END;
  IF v_unfinished = 0 THEN
    v_events := v_events || jsonb_build_array(
      jsonb_build_object('type', 'RUN_' || v_status, 'payload', '{}'::jsonb));
  END IF;
  -- Before the final update, because a finished run cannot change.
  PERFORM relay.append_events(p_run.tenant_id, p_run.id, v_events, p_now);
  UPDATE relay.workflow_runs r
  SET status = v_status, unfinished = v_unfinished, failed = v_failed,
      succeeded = r.succeeded + (v_next = 'SUCCEEDED')::integer,
      active = r.active - 1, ready = r.ready + v_ready,
      finished_at = CASE WHEN v_unfinished = 0 THEN p_now END
  WHERE r.tenant_id = p_run.tenant_id AND r.id = p_run.id;
  IF p_run.max_active IS NOT NULL THEN
    PERFORM relay.admit_tasks(p_run.tenant_id, p_run.id);
  END IF;
  UPDATE relay.tenant_runtime t
  SET active_tasks = t.active_tasks - 1, ready_tasks = t.ready_tasks + v_ready,
      open_runs = t.open_runs - (v_unfinished = 0)::integer
  WHERE t.tenant_id = p_run.tenant_id;
END $$;

-- As in 0008, with the same change.
CREATE OR REPLACE FUNCTION relay.promote_retries(p_tenant uuid, p_limit integer) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tasks uuid[];
  v_run record;
  v_now timestamptz;
BEGIN
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  v_now := clock_timestamp();
  v_tasks := ARRAY(
    SELECT k.id FROM relay.task_runs k
    WHERE k.tenant_id = p_tenant AND k.state = 'RETRY_WAIT' AND k.available_at <= v_now
    ORDER BY k.available_at, k.id LIMIT least(p_limit, 100));
  PERFORM 1 FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id IN (
    SELECT k.run_id FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.id = ANY (v_tasks))
  ORDER BY r.id FOR UPDATE;
  v_tasks := ARRAY(
    SELECT k.id FROM relay.task_runs k
    JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
    WHERE k.tenant_id = p_tenant AND k.id = ANY (v_tasks) AND k.state = 'RETRY_WAIT'
      AND r.status IN ('RUNNING', 'PAUSED')
    ORDER BY k.id FOR UPDATE OF k);
  IF cardinality(v_tasks) = 0 THEN RETURN 0; END IF;

  UPDATE relay.task_runs k SET state = 'READY', claimable = r.status <> 'PAUSED' AND r.max_active IS NULL
  FROM relay.workflow_runs r
  WHERE k.tenant_id = p_tenant AND k.id = ANY (v_tasks)
    AND r.tenant_id = k.tenant_id AND r.id = k.run_id;
  FOR v_run IN
    SELECT k.run_id AS id, count(*)::integer AS promoted, jsonb_agg(jsonb_build_object(
      'type', 'TASK_READY', 'payload', jsonb_build_object('taskId', k.id, 'nodeId', k.node_id))
      ORDER BY k.node_index) AS events
    FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.id = ANY (v_tasks)
    GROUP BY k.run_id ORDER BY k.run_id
  LOOP
    PERFORM relay.append_events(p_tenant, v_run.id, v_run.events, v_now);
    UPDATE relay.workflow_runs r SET ready = r.ready + v_run.promoted
    WHERE r.tenant_id = p_tenant AND r.id = v_run.id;
    PERFORM relay.admit_tasks(p_tenant, v_run.id);
  END LOOP;
  UPDATE relay.tenant_runtime t SET ready_tasks = t.ready_tasks + cardinality(v_tasks)
  WHERE t.tenant_id = p_tenant;
  RETURN cardinality(v_tasks);
END $$;

-- As in 0011, with the same change.
CREATE OR REPLACE FUNCTION relay.pause_run(p_tenant uuid, p_run uuid, p_paused boolean)
  RETURNS TABLE (status text, changed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_run relay.workflow_runs;
  v_status text;
BEGIN
  IF p_tenant IS DISTINCT FROM relay.current_tenant() THEN
    RAISE EXCEPTION 'wrong tenant' USING ERRCODE = '42501';
  END IF;
  IF p_paused IS NULL THEN
    RAISE EXCEPTION 'pause or resume' USING ERRCODE = '22023';
  END IF;
  -- Claims hold this lock too, so a claim commits either before the pause or finds nothing.
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO v_run FROM relay.workflow_runs r
  WHERE r.tenant_id = p_tenant AND r.id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such run' USING ERRCODE = 'RL006'; END IF;
  IF v_run.status NOT IN ('QUEUED', 'RUNNING', 'PAUSED') THEN
    RAISE EXCEPTION 'the run is ending or has ended' USING ERRCODE = 'RL007';
  ELSIF (v_run.status = 'PAUSED') = p_paused THEN
    RETURN QUERY SELECT v_run.status, false;
    RETURN;
  END IF;

  PERFORM 1 FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run AND k.state = 'READY'
  ORDER BY k.id FOR UPDATE;
  UPDATE relay.task_runs k SET claimable = NOT p_paused AND v_run.max_active IS NULL
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run AND k.state = 'READY';
  v_status := CASE
    WHEN p_paused THEN 'PAUSED'
    WHEN v_run.started_at IS NULL THEN 'QUEUED'
    ELSE 'RUNNING'
  END;
  PERFORM relay.append_events(p_tenant, p_run, jsonb_build_array(jsonb_build_object(
    'type', CASE WHEN p_paused THEN 'RUN_PAUSED' ELSE 'RUN_RESUMED' END,
    'payload', '{}'::jsonb)), clock_timestamp());
  UPDATE relay.workflow_runs r SET status = v_status
  WHERE r.tenant_id = p_tenant AND r.id = p_run;
  PERFORM relay.admit_tasks(p_tenant, p_run); -- Does nothing while the run is paused.
  RETURN QUERY SELECT v_status, true;
END $$;

-- As in 0008, and now also finds tasks that are held back for no reason.
CREATE OR REPLACE FUNCTION relay.find_inconsistencies(p_tenant uuid)
  RETURNS TABLE (problem text, run_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH open_runs AS (
    SELECT r.* FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.finished_at IS NULL
  ), counted AS (
    SELECT r.id, count(k.id) AS total,
      count(*) FILTER (WHERE k.state = 'RUNNING') AS active,
      count(*) FILTER (WHERE k.state = 'READY') AS ready,
      count(*) FILTER (WHERE k.state = 'READY' AND k.claimable) AS admitted,
      count(*) FILTER (WHERE k.state = 'RETRY_WAIT') AS waiting,
      count(*) FILTER (WHERE k.state = 'SUCCEEDED') AS succeeded,
      count(*) FILTER (WHERE k.state = 'FAILED') AS failed,
      count(k.id) FILTER (WHERE k.finished_at IS NULL) AS unfinished
    FROM open_runs r LEFT JOIN relay.task_runs k ON k.tenant_id = p_tenant AND k.run_id = r.id
    GROUP BY r.id
  ), blocked AS (
    SELECT k.run_id, k.pending_parents <> count(p.id) FILTER (WHERE p.state <> 'SUCCEEDED') AS wrong
    FROM open_runs r
    JOIN relay.task_runs k ON k.tenant_id = p_tenant AND k.run_id = r.id AND k.state = 'BLOCKED'
    LEFT JOIN relay.task_edges e
      ON e.tenant_id = p_tenant AND e.run_id = r.id AND e.child_task_id = k.id
    LEFT JOIN relay.task_runs p ON p.tenant_id = p_tenant AND p.id = e.parent_task_id
    GROUP BY k.run_id, k.id, k.pending_parents
  )
  SELECT 'RUN_COUNTERS', r.id FROM open_runs r JOIN counted c ON c.id = r.id
  WHERE (r.total, r.active, r.ready, r.succeeded, r.failed, r.unfinished)
    <> (c.total, c.active, c.ready, c.succeeded, c.failed, c.unfinished)
  UNION ALL
  SELECT 'RUN_CANNOT_PROGRESS', c.id FROM counted c WHERE c.active + c.ready + c.waiting = 0
  UNION ALL
  -- A ready task is held back although nothing is in its way, or too many are let through.
  SELECT 'TASKS_HELD_BACK', r.id FROM open_runs r JOIN counted c ON c.id = r.id
  WHERE r.status IN ('QUEUED', 'RUNNING')
    AND c.admitted <> least(c.ready, coalesce(r.max_active - c.active, c.ready))
  UNION ALL
  SELECT DISTINCT 'PENDING_PARENTS', b.run_id FROM blocked b WHERE b.wrong
  UNION ALL
  SELECT 'TENANT_COUNTERS', NULL FROM relay.tenant_runtime t
  WHERE t.tenant_id = p_tenant AND (t.open_runs, t.active_tasks, t.ready_tasks) <> (
    SELECT count(*), coalesce(sum(c.active), 0), coalesce(sum(c.ready), 0) FROM counted c)
$$;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
