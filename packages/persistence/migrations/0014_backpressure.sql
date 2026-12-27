-- Up Migration
-- Limits that refuse new work: stored data per tenant, and waiting work in the whole system.
-- Neither ever refuses the result of work that was accepted. See docs/low-level-design.md.
GRANT CREATE ON SCHEMA relay TO relay_engine;

---------------------------------------------------------------- stored data

-- Bytes as text, before PostgreSQL compresses them. Each task also counts as 4 KiB for its rows,
-- events and index entries, which is about what the Phase 3 load check measured.
ALTER TABLE relay.tenant_limits ADD COLUMN max_stored_bytes bigint NOT NULL DEFAULT 5368709120
  CHECK (max_stored_bytes > 0);
ALTER TABLE relay.tenant_runtime ADD COLUMN run_bytes bigint NOT NULL DEFAULT 0
  CHECK (run_bytes >= 0);

-- Not in tenant_runtime, because saving a definition takes several round trips, and the engine
-- must not wait for them (ADR 0004). Locked after the draft, and never together with that row.
CREATE TABLE relay.tenant_storage (
  tenant_id uuid PRIMARY KEY REFERENCES relay.tenants,
  definition_bytes bigint NOT NULL CHECK (definition_bytes >= 0)
);
ALTER TABLE relay.tenant_storage ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON relay.tenant_storage TO relay_api
  USING (tenant_id = (SELECT relay.current_tenant()))
  WITH CHECK (tenant_id = (SELECT relay.current_tenant()));
CREATE POLICY engine_access ON relay.tenant_storage TO relay_engine
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE (definition_bytes) ON relay.tenant_storage TO relay_api;
GRANT UPDATE (run_bytes) ON relay.tenant_runtime TO relay_api;

-- What is stored already. The migration role owns the tables but sees no rows, so this needs the
-- engine's rights.
GRANT SELECT ON relay.workflow_drafts TO relay_engine;
GRANT INSERT ON relay.tenant_storage TO relay_engine;
SET LOCAL ROLE relay_engine;
INSERT INTO relay.tenant_storage (tenant_id, definition_bytes)
SELECT d.tenant_id, sum(octet_length(d.definition::text)) FROM (
  SELECT tenant_id, definition FROM relay.workflow_drafts
  UNION ALL SELECT tenant_id, definition FROM relay.workflow_versions) AS d
GROUP BY d.tenant_id;
UPDATE relay.tenant_runtime t SET run_bytes = stored.bytes FROM (
  SELECT tenant_id, sum(bytes) AS bytes FROM (
    SELECT tenant_id, octet_length(input::text) + total * 4096 AS bytes FROM relay.workflow_runs
    UNION ALL
    SELECT tenant_id, octet_length(output::text) FROM relay.task_runs WHERE output IS NOT NULL
  ) AS part GROUP BY tenant_id) AS stored
WHERE t.tenant_id = stored.tenant_id;
RESET ROLE;
REVOKE SELECT ON relay.workflow_drafts FROM relay_engine;
REVOKE INSERT ON relay.tenant_storage FROM relay_engine;

-- A trigger, so that no way of storing a definition can forget to count it. It runs with the rights
-- of whoever stores the definition. A change that makes a definition smaller is always accepted.
CREATE FUNCTION relay.count_definition() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_change bigint := octet_length(NEW.definition::text);
  v_total bigint;
BEGIN
  IF TG_OP = 'UPDATE' THEN v_change := v_change - octet_length(OLD.definition::text); END IF;
  INSERT INTO relay.tenant_storage AS s (tenant_id, definition_bytes)
  -- Never negative, because the table's CHECK is applied before the conflict is noticed.
  VALUES (NEW.tenant_id, greatest(v_change, 0))
  ON CONFLICT (tenant_id) DO UPDATE SET definition_bytes = s.definition_bytes + v_change
  RETURNING s.definition_bytes INTO v_total;
  IF v_change > 0 AND EXISTS (
    SELECT 1 FROM relay.tenant_limits l JOIN relay.tenant_runtime t ON t.tenant_id = l.tenant_id
    WHERE l.tenant_id = NEW.tenant_id AND v_total + t.run_bytes > l.max_stored_bytes) THEN
    RAISE EXCEPTION 'storage limit reached' USING ERRCODE = 'RL009';
  END IF;
  RETURN NULL;
END $$;
GRANT EXECUTE ON FUNCTION relay.count_definition TO relay_api;
CREATE TRIGGER count_draft AFTER INSERT OR UPDATE OF definition ON relay.workflow_drafts
  FOR EACH ROW EXECUTE FUNCTION relay.count_definition();
CREATE TRIGGER count_version AFTER INSERT ON relay.workflow_versions
  FOR EACH ROW EXECUTE FUNCTION relay.count_definition();

---------------------------------------------------------------- waiting work

-- One row. Only an operator with access to the database changes it.
CREATE TABLE relay.system_limits (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  max_ready_tasks bigint NOT NULL DEFAULT 100000 CHECK (max_ready_tasks > 0)
);
INSERT INTO relay.system_limits DEFAULT VALUES;
GRANT SELECT ON relay.system_limits TO relay_engine;

-- True if so many tasks of all tenants wait that new runs must be refused.
--
-- Read without locks. An exact answer would need one row that every transition of every tenant
-- locks. So starts that happen at the same moment can pass the limit together. What it protects is
-- the system, not a promise to anyone, so this is close enough.
--
-- It has the engine's rights, because it looks at all tenants. It tells the caller only yes or no.
CREATE FUNCTION relay.is_overloaded() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(sum(t.ready_tasks), 0) >= (SELECT l.max_ready_tasks FROM relay.system_limits l)
  FROM relay.tenant_runtime t WHERE t.ready_tasks > 0
$$;
ALTER FUNCTION relay.is_overloaded OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.is_overloaded TO relay_api;

-- As in 0013, and now also with both limits.
-- Further errors: RL009 storage limit of the tenant, RL010 too much work waits in the system.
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

-- As in 0013, and now also counts the stored output. It never refuses one: the work is done.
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
      open_runs = t.open_runs - (v_unfinished = 0)::integer,
      run_bytes = t.run_bytes
        + CASE WHEN v_next = 'SUCCEEDED' THEN octet_length(p_output::text) ELSE 0 END
  WHERE t.tenant_id = p_run.tenant_id;
END $$;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
