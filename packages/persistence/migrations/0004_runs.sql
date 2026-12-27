-- Up Migration
-- Runs, their tasks and events, and the function that starts a run.
-- See docs/low-level-design.md, sections 2 to 4.

CREATE TABLE relay.workflow_runs (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  version_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN
    ('QUEUED', 'RUNNING', 'PAUSED', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'CANCELLED')),
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  total integer NOT NULL CHECK (total > 0),
  unfinished integer NOT NULL CHECK (unfinished BETWEEN 0 AND total),
  succeeded integer NOT NULL DEFAULT 0 CHECK (succeeded >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  active integer NOT NULL DEFAULT 0 CHECK (active >= 0),
  ready integer NOT NULL CHECK (ready >= 0),
  next_event_seq bigint NOT NULL DEFAULT 1 CHECK (next_event_seq > 0),
  created_at timestamptz NOT NULL,
  deadline_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  cancel_reason text CHECK (length(cancel_reason) <= 200),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, workflow_id) REFERENCES relay.workflows,
  FOREIGN KEY (tenant_id, version_id) REFERENCES relay.workflow_versions,
  CHECK (active + ready <= unfinished),
  CHECK (succeeded + failed + unfinished <= total),
  CHECK ((status IN ('SUCCEEDED', 'FAILED', 'CANCELLED')) = (finished_at IS NOT NULL)),
  CHECK (finished_at IS NULL OR unfinished = 0)
) WITH (fillfactor = 70);
CREATE INDEX workflow_runs_history ON relay.workflow_runs (tenant_id, created_at DESC, id DESC);

CREATE TABLE relay.task_runs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  node_id text NOT NULL,
  -- Position in the published definition, which holds the task's config and input mapping.
  node_index smallint NOT NULL CHECK (node_index >= 0),
  handler_type text NOT NULL,
  handler_version integer NOT NULL,
  effect_class text NOT NULL CHECK (effect_class IN ('PURE', 'IDEMPOTENT', 'NON_IDEMPOTENT')),
  state text NOT NULL CHECK (state IN
    ('BLOCKED', 'READY', 'RUNNING', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED')),
  claimable boolean NOT NULL DEFAULT true,
  pending_parents integer NOT NULL CHECK (pending_parents >= 0),
  available_at timestamptz NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL CHECK (max_attempts > 0),
  timeout_ms integer NOT NULL CHECK (timeout_ms > 0),
  fence bigint NOT NULL DEFAULT 0 CHECK (fence >= 0),
  lease_owner uuid,
  lease_expires_at timestamptz,
  attempt_deadline timestamptz,
  output jsonb,
  error jsonb,
  finished_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, run_id, node_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES relay.workflow_runs,
  CHECK (attempt_count BETWEEN 0 AND max_attempts),
  CHECK (lease_expires_at <= attempt_deadline),
  -- A lease exists exactly while the task is running.
  CHECK ((state = 'RUNNING') = (lease_owner IS NOT NULL)),
  CHECK ((state = 'RUNNING') = (lease_expires_at IS NOT NULL)),
  CHECK ((state = 'RUNNING') = (attempt_deadline IS NOT NULL)),
  CHECK ((state IN ('SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED')) = (finished_at IS NOT NULL)),
  -- A task waits for its parents exactly while it is blocked, unless it was given up.
  CHECK (state <> 'BLOCKED' OR pending_parents > 0),
  CHECK (pending_parents = 0 OR state IN ('BLOCKED', 'SKIPPED', 'CANCELLED'))
) WITH (fillfactor = 70);
CREATE INDEX task_runs_ready ON relay.task_runs (tenant_id, available_at, id)
  WHERE state = 'READY' AND claimable;

CREATE TABLE relay.task_edges (
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL,
  parent_task_id uuid NOT NULL,
  child_task_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, run_id, parent_task_id, child_task_id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES relay.workflow_runs,
  FOREIGN KEY (tenant_id, parent_task_id) REFERENCES relay.task_runs,
  FOREIGN KEY (tenant_id, child_task_id) REFERENCES relay.task_runs,
  CHECK (parent_task_id <> child_task_id)
);
CREATE INDEX task_edges_child ON relay.task_edges (tenant_id, run_id, child_task_id);

CREATE TABLE relay.run_events (
  tenant_id uuid NOT NULL,
  run_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq > 0),
  type text NOT NULL CHECK (length(type) BETWEEN 1 AND 50),
  payload_version smallint NOT NULL DEFAULT 1,
  payload jsonb NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, run_id, seq),
  FOREIGN KEY (tenant_id, run_id) REFERENCES relay.workflow_runs
);

CREATE TABLE relay.idempotency_keys (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  actor_id uuid NOT NULL,
  operation text NOT NULL CHECK (length(operation) BETWEEN 1 AND 50),
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  request_hash bytea NOT NULL CHECK (length(request_hash) = 32),
  run_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, actor_id, operation, key),
  -- Checked at commit, because the key is reserved before the run is inserted.
  FOREIGN KEY (tenant_id, run_id) REFERENCES relay.workflow_runs DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX idempotency_keys_expiry ON relay.idempotency_keys (expires_at);

CREATE TRIGGER finished_runs_immutable BEFORE UPDATE ON relay.workflow_runs
  FOR EACH ROW WHEN (OLD.finished_at IS NOT NULL) EXECUTE FUNCTION relay.reject_change();
CREATE TRIGGER run_events_immutable BEFORE UPDATE ON relay.run_events
  FOR EACH ROW EXECUTE FUNCTION relay.reject_change();

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'workflow_runs', 'task_runs', 'task_edges', 'run_events', 'idempotency_keys'
  ] LOOP
    EXECUTE format(
      'ALTER TABLE relay.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON relay.%I TO relay_api
         USING (tenant_id = (SELECT relay.current_tenant()))
         WITH CHECK (tenant_id = (SELECT relay.current_tenant()))', target);
    EXECUTE format(
      'CREATE POLICY engine_access ON relay.%I TO relay_engine USING (true) WITH CHECK (true)',
      target);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON relay.workflow_runs, relay.task_runs, relay.task_edges,
  relay.run_events, relay.idempotency_keys TO relay_api;
GRANT UPDATE (request_hash, run_id, expires_at) ON relay.idempotency_keys TO relay_api;
GRANT UPDATE (open_runs, ready_tasks) ON relay.tenant_runtime TO relay_api;

-- Starts a run, or returns the run that the same request started before.
-- Runs with the caller's rights, so row-level security still applies. It sets the tenant
-- itself, so that starting a run is one statement and one commit (ADR 0004).
-- Errors: RL001 quota, RL002 key reused for another request, RL003 not allowed.
CREATE FUNCTION relay.start_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_version uuid, p_input jsonb
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_run uuid := gen_random_uuid();
  v_known relay.idempotency_keys;
  v_version relay.workflow_versions;
  v_runtime relay.tenant_runtime;
  v_limits relay.tenant_limits;
  v_now timestamptz;
  v_total integer;
  v_ready integer;
BEGIN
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
  VALUES (p_tenant, p_actor, 'run.start', p_key, p_request_hash, v_run,
    clock_timestamp() + interval '24 hours')
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO STRICT v_known FROM relay.idempotency_keys k
    WHERE k.tenant_id = p_tenant AND k.actor_id = p_actor AND k.operation = 'run.start'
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
    WHERE k.tenant_id = p_tenant AND k.actor_id = p_actor AND k.operation = 'run.start'
      AND k.key = p_key;
  END IF;

  -- 2. Tenant. The counters cannot change until this transaction ends.
  SELECT * INTO STRICT v_runtime FROM relay.tenant_runtime t
  WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO STRICT v_limits FROM relay.tenant_limits l WHERE l.tenant_id = p_tenant;
  SELECT * INTO STRICT v_version FROM relay.workflow_versions v
  WHERE v.tenant_id = p_tenant AND v.id = p_version;

  SELECT count(*), count(*) FILTER (WHERE jsonb_array_length(n -> 'dependsOn') = 0)
  INTO v_total, v_ready FROM jsonb_array_elements(v_version.definition -> 'nodes') n;
  IF v_runtime.open_runs >= v_limits.max_open_runs
    OR v_runtime.ready_tasks + v_ready > v_limits.max_ready_tasks THEN
    RAISE EXCEPTION 'tenant quota reached' USING ERRCODE = 'RL001';
  END IF;

  -- 3. The run and its whole graph.
  v_now := clock_timestamp();
  INSERT INTO relay.workflow_runs (tenant_id, id, workflow_id, version_id, input, total,
    unfinished, ready, next_event_seq, created_at, deadline_at)
  VALUES (p_tenant, v_run, v_version.workflow_id, v_version.id, p_input, v_total,
    v_total, v_ready, 2, v_now,
    v_now + (v_version.definition ->> 'runTimeoutMs')::bigint * interval '1 millisecond');

  INSERT INTO relay.task_runs (tenant_id, run_id, node_id, node_index, handler_type,
    handler_version, effect_class, state, pending_parents, available_at, max_attempts, timeout_ms)
  SELECT p_tenant, v_run, n ->> 'id', position - 1, n ->> 'type',
    (n ->> 'handlerVersion')::integer, n ->> 'effectClass',
    CASE WHEN jsonb_array_length(n -> 'dependsOn') = 0 THEN 'READY' ELSE 'BLOCKED' END,
    jsonb_array_length(n -> 'dependsOn'), v_now, (n #>> '{retry,maxAttempts}')::integer,
    (n ->> 'timeoutMs')::integer
  FROM jsonb_array_elements(v_version.definition -> 'nodes') WITH ORDINALITY AS nodes (n, position);

  INSERT INTO relay.task_edges (tenant_id, run_id, parent_task_id, child_task_id)
  SELECT p_tenant, v_run, parent.id, child.id
  FROM jsonb_array_elements(v_version.definition -> 'nodes') n
  CROSS JOIN jsonb_array_elements_text(n -> 'dependsOn') AS parent_node
  JOIN relay.task_runs child ON child.tenant_id = p_tenant AND child.run_id = v_run
    AND child.node_id = n ->> 'id'
  JOIN relay.task_runs parent ON parent.tenant_id = p_tenant AND parent.run_id = v_run
    AND parent.node_id = parent_node;

  INSERT INTO relay.run_events (tenant_id, run_id, seq, type, payload, at)
  VALUES (p_tenant, v_run, 1, 'RUN_CREATED', jsonb_build_object(
    'version', v_version.version_no, 'total', v_total, 'ready', v_ready), v_now);
  UPDATE relay.tenant_runtime t
  SET open_runs = open_runs + 1, ready_tasks = ready_tasks + v_ready
  WHERE t.tenant_id = p_tenant;
  INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
    resource_id, outcome, request_id, details)
  VALUES (p_tenant, p_actor_kind, p_actor, 'run.start', 'run', v_run::text, 'ALLOWED',
    p_request_id, jsonb_build_object('versionId', v_version.id));

  RETURN QUERY SELECT v_run, v_version.workflow_id, v_version.version_no, 'QUEUED', v_now, false;
END $$;
GRANT EXECUTE ON FUNCTION relay.start_run TO relay_api;
