-- Up Migration
-- Running a finished run again. See docs/low-level-design.md, section 4.

-- No foreign key: retention may remove the earlier run first, and finished runs cannot change.
ALTER TABLE relay.workflow_runs
  ADD COLUMN rerun_of uuid,
  ADD COLUMN rerun_mode text CHECK (rerun_mode IN ('FULL', 'FROM_FAILED')),
  ADD CONSTRAINT rerun_complete CHECK ((rerun_of IS NULL) = (rerun_mode IS NULL));
-- True if the output was taken from the earlier run, so that there was no attempt in this one.
ALTER TABLE relay.task_runs
  ADD COLUMN imported boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT imported_succeeded
    CHECK (NOT imported OR (state = 'SUCCEEDED' AND attempt_count = 0));

-- The tasks of an ended run that may have changed something outside without Relay knowing. A
-- person must look before they run again. This includes IDEMPOTENT tasks, because a new run has a
-- new provider key, so the provider cannot recognize the repetition. It includes cancelled tasks,
-- because a success that arrives after the cancel is discarded. It looks at every attempt,
-- because the last failure says nothing about an earlier timeout.
CREATE FUNCTION relay.uncertain_tasks(p_tenant uuid, p_run uuid)
  RETURNS TABLE (node_id text, node_index integer)
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.node_id, k.node_index FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run
    AND k.effect_class <> 'PURE' AND k.state <> 'SUCCEEDED'
    AND EXISTS (
      SELECT 1 FROM relay.task_attempts a WHERE a.tenant_id = p_tenant AND a.task_id = k.id
        AND NOT coalesce((a.error ->> 'effectNotPerformed')::boolean, false))
$$;
GRANT EXECUTE ON FUNCTION relay.uncertain_tasks TO relay_api;

-- Creates a run from a version, or from an earlier run that has ended. The body of start_run
-- (0004) moved here, so that both have the same idempotency, quota and graph.
--
-- From an earlier run it takes the version and the input. FULL starts from the beginning.
-- FROM_FAILED also takes the outputs of the tasks that succeeded, and runs only the others.
-- `p_acknowledged` names the tasks whose effect may have happened, after somebody has checked.
--
-- Runs with the caller's rights, so row-level security still applies. It sets the tenant
-- itself, so that starting a run is one statement and one commit (ADR 0004).
-- Errors: RL001 quota, RL002 key reused for another request, RL003 not allowed, RL006 no such
-- run, RL007 the run has not ended or nothing in it is left to do, RL008 not acknowledged.
CREATE FUNCTION relay.create_run(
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
    unfinished, succeeded, ready, next_event_seq, created_at, deadline_at, rerun_of, rerun_mode)
  VALUES (p_tenant, v_run, v_version.workflow_id, v_version.id, coalesce(v_source.input, p_input),
    v_total, v_total - cardinality(v_imported), cardinality(v_imported), v_ready,
    2 + cardinality(v_imported), v_now,
    v_now + (v_version.definition ->> 'runTimeoutMs')::bigint * interval '1 millisecond',
    p_source, p_mode);

  INSERT INTO relay.task_runs (tenant_id, run_id, node_id, node_index, handler_type,
    handler_version, effect_class, state, pending_parents, available_at, max_attempts, timeout_ms,
    imported, output, finished_at)
  SELECT p_tenant, v_run, n ->> 'id', position - 1, n ->> 'type',
    (n ->> 'handlerVersion')::integer, n ->> 'effectClass',
    CASE WHEN old.id IS NOT NULL THEN 'SUCCEEDED' WHEN waits.parents = 0 THEN 'READY'
      ELSE 'BLOCKED' END,
    waits.parents, v_now, (n #>> '{retry,maxAttempts}')::integer, (n ->> 'timeoutMs')::integer,
    old.id IS NOT NULL, old.output, CASE WHEN old.id IS NOT NULL THEN v_now END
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
GRANT EXECUTE ON FUNCTION relay.create_run TO relay_api;

-- The same signature as before, so the previous version of the API keeps working.
CREATE OR REPLACE FUNCTION relay.start_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_version uuid, p_input jsonb
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY SELECT * FROM relay.create_run(p_tenant, p_actor_kind, p_actor, p_roles,
    p_request_id, p_key, p_request_hash, p_version, p_input, NULL, NULL, NULL);
END $$;

CREATE FUNCTION relay.rerun_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_source uuid, p_mode text, p_acknowledged text[]
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN QUERY SELECT * FROM relay.create_run(p_tenant, p_actor_kind, p_actor, p_roles,
    p_request_id, p_key, p_request_hash, NULL, NULL, p_source, p_mode, p_acknowledged);
END $$;
GRANT EXECUTE ON FUNCTION relay.rerun_run TO relay_api;
