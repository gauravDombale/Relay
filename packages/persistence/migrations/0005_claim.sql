-- Up Migration
-- Attempts, and the function workers use to claim tasks. See docs/low-level-design.md, section 4.
GRANT CREATE ON SCHEMA relay TO relay_engine;

CREATE TABLE relay.task_attempts (
  tenant_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no > 0),
  run_id uuid NOT NULL,
  fence bigint NOT NULL CHECK (fence > 0),
  worker_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  outcome text CHECK (outcome IN
    ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LEASE_EXPIRED', 'TIMEOUT')),
  error jsonb,
  PRIMARY KEY (tenant_id, task_id, attempt_no),
  UNIQUE (tenant_id, task_id, fence),
  FOREIGN KEY (tenant_id, task_id) REFERENCES relay.task_runs,
  FOREIGN KEY (tenant_id, run_id) REFERENCES relay.workflow_runs,
  CHECK ((finished_at IS NULL) = (outcome IS NULL))
);
-- An attempt gets one outcome, ever.
CREATE TRIGGER finished_attempts_immutable BEFORE UPDATE ON relay.task_attempts
  FOR EACH ROW WHEN (OLD.finished_at IS NOT NULL) EXECUTE FUNCTION relay.reject_change();

ALTER TABLE relay.task_attempts ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON relay.task_attempts TO relay_api
  USING (tenant_id = (SELECT relay.current_tenant()))
  WITH CHECK (tenant_id = (SELECT relay.current_tenant()));
CREATE POLICY engine_access ON relay.task_attempts TO relay_engine USING (true) WITH CHECK (true);
GRANT SELECT ON relay.task_attempts TO relay_api;

CREATE INDEX tenant_runtime_fairness ON relay.tenant_runtime (last_claimed_at, tenant_id)
  WHERE ready_tasks > 0;

GRANT SELECT, INSERT, UPDATE ON relay.task_attempts TO relay_engine;
GRANT SELECT, UPDATE ON relay.workflow_runs, relay.task_runs, relay.tenant_runtime TO relay_engine;
GRANT SELECT ON relay.task_edges, relay.tenant_limits, relay.workflow_versions TO relay_engine;
GRANT SELECT, INSERT ON relay.run_events TO relay_engine;

-- Adds events to a run whose row the caller has locked. Numbers have no gaps, because they
-- come from the run row and roll back together with it. `p_events` is a list of
-- {"type": ..., "payload": {...}}.
CREATE FUNCTION relay.append_events(p_tenant uuid, p_run uuid, p_events jsonb, p_at timestamptz)
  RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_next bigint;
BEGIN
  UPDATE relay.workflow_runs r SET next_event_seq = r.next_event_seq + jsonb_array_length(p_events)
  WHERE r.tenant_id = p_tenant AND r.id = p_run RETURNING r.next_event_seq INTO STRICT v_next;
  INSERT INTO relay.run_events (tenant_id, run_id, seq, type, payload, at)
  SELECT p_tenant, p_run, v_next - jsonb_array_length(p_events) + position - 1,
    e ->> 'type', e -> 'payload', p_at
  FROM jsonb_array_elements(p_events) WITH ORDINALITY AS events (e, position);
END $$;
GRANT EXECUTE ON FUNCTION relay.append_events TO relay_engine;

-- Claims up to `p_slots` tasks of one tenant for a worker that supports the given handlers.
-- The caller must not run a task before this has committed.
CREATE FUNCTION relay.claim_tasks(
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

  -- 1. Tenants with work for this worker, the one that has waited longest first. Read without
  -- locks, so everything is checked again below.
  v_candidates := ARRAY(
    SELECT t.tenant_id FROM relay.tenant_runtime t
    JOIN relay.tenant_limits l ON l.tenant_id = t.tenant_id
    WHERE t.ready_tasks > 0 AND t.active_tasks < l.max_active_tasks AND EXISTS (
      SELECT 1 FROM relay.task_runs k
      WHERE k.tenant_id = t.tenant_id AND k.state = 'READY' AND k.claimable
        AND (k.handler_type, k.handler_version) IN (SELECT * FROM unnest(p_types, p_versions)))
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

  -- 3. The lock makes the counters exact, so the quota cannot be exceeded.
  SELECT least(p_slots, 10, l.max_active_tasks - v_runtime.active_tasks) INTO STRICT v_allowed
  FROM relay.tenant_limits l WHERE l.tenant_id = v_runtime.tenant_id;
  IF v_allowed < 1 THEN RETURN; END IF;
  v_tasks := ARRAY(
    SELECT k.id FROM relay.task_runs k
    WHERE k.tenant_id = v_runtime.tenant_id AND k.state = 'READY' AND k.claimable
      AND (k.handler_type, k.handler_version) IN (SELECT * FROM unnest(p_types, p_versions))
    ORDER BY k.available_at, k.id LIMIT v_allowed);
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

ALTER FUNCTION relay.claim_tasks OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.claim_tasks TO relay_worker;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
