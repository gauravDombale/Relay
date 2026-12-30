-- Up Migration
-- Removes what is old: finished runs, expired keys and sessions, the history of schedules and old
-- audit events. See docs/adr/0007-deployment-and-retention.md and docs/low-level-design.md.
GRANT CREATE ON SCHEMA relay TO relay_engine;

---------------------------------------------------------------- references that can be deleted

-- PostgreSQL looks for references whenever a row is deleted. These had no index to look with, so
-- each deleted task would have read the whole history of its tenant. Now they include the run,
-- which existing indexes start with. They also prove that both ends of an edge are in one run.
ALTER TABLE relay.task_runs ADD CONSTRAINT task_runs_in_run UNIQUE (tenant_id, run_id, id);
ALTER TABLE relay.task_edges
  DROP CONSTRAINT task_edges_tenant_id_parent_task_id_fkey,
  DROP CONSTRAINT task_edges_tenant_id_child_task_id_fkey,
  ADD CONSTRAINT task_edges_parent_in_run FOREIGN KEY (tenant_id, run_id, parent_task_id)
    REFERENCES relay.task_runs (tenant_id, run_id, id),
  ADD CONSTRAINT task_edges_child_in_run FOREIGN KEY (tenant_id, run_id, child_task_id)
    REFERENCES relay.task_runs (tenant_id, run_id, id);
-- The task's own reference proves that the run exists.
ALTER TABLE relay.task_attempts
  DROP CONSTRAINT task_attempts_tenant_id_run_id_fkey,
  DROP CONSTRAINT task_attempts_tenant_id_task_id_fkey,
  ADD CONSTRAINT task_attempts_in_run FOREIGN KEY (tenant_id, run_id, task_id)
    REFERENCES relay.task_runs (tenant_id, run_id, id);
CREATE INDEX idempotency_keys_run ON relay.idempotency_keys (tenant_id, run_id);

-- For finding the oldest rows.
CREATE INDEX workflow_runs_finished ON relay.workflow_runs (finished_at)
  WHERE finished_at IS NOT NULL;
CREATE INDEX audit_events_age ON relay.audit_events (at);
CREATE INDEX schedule_firings_age ON relay.schedule_firings (scheduled_at)
  WHERE status <> 'PENDING';

GRANT DELETE ON relay.workflow_runs, relay.task_runs, relay.task_edges, relay.task_attempts,
  relay.run_events, relay.schedule_firings, relay.user_sessions, relay.audit_events
  TO relay_engine;
GRANT SELECT, UPDATE, DELETE ON relay.idempotency_keys TO relay_engine;
-- Only for FOR UPDATE, which needs it. Nothing changes an event.
GRANT UPDATE ON relay.audit_events TO relay_engine;

---------------------------------------------------------------- finished runs

-- Runs that ended more than this many days ago, the oldest first.
CREATE FUNCTION relay.old_runs(p_days integer, p_limit integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, tasks integer)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- The clock is read once, in its own query. Otherwise the index could not be used.
  SELECT r.tenant_id, r.id, r.total FROM relay.workflow_runs r
  WHERE r.finished_at < (SELECT clock_timestamp() - make_interval(days => greatest(p_days, 1)))
  ORDER BY r.finished_at, r.id LIMIT least(p_limit, 1000)
$$;

-- Removes these runs of one tenant with everything that belongs to them, gives their storage back
-- and writes one audit event. It checks every run again, so a wrong list removes nothing that is
-- still open or too young. Runs that another transaction needs are left for the next pass.
CREATE FUNCTION relay.purge_runs(p_tenant uuid, p_runs uuid[], p_days integer)
  RETURNS TABLE (runs integer, tasks integer, bytes bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_before timestamptz;
  v_ids uuid[];
  v_sizes bigint[];
  v_runs uuid[];
  v_tasks integer;
  v_bytes bigint;
BEGIN
  IF p_days IS NULL OR p_days < 1 OR cardinality(p_runs) > 100 THEN
    RAISE EXCEPTION 'runs are kept for at least a day, and removed 100 at a time'
      USING ERRCODE = '22023';
  END IF;
  v_before := clock_timestamp() - make_interval(days => p_days);

  -- 1. Idempotency keys, which are locked before the tenant. A key that is being used again right
  -- now is skipped and not waited for, and step 3 then leaves its run for the next pass.
  DELETE FROM relay.idempotency_keys d
  WHERE (d.tenant_id, d.actor_id, d.operation, d.key) IN (
    SELECT k.tenant_id, k.actor_id, k.operation, k.key FROM relay.idempotency_keys k
    WHERE k.tenant_id = p_tenant AND k.run_id = ANY (p_runs) AND k.expires_at <= clock_timestamp()
    FOR UPDATE SKIP LOCKED);

  -- 2. Which runs are old enough, and how much each one frees. Read before the lock, because reading large outputs takes time and a
  -- finished run cannot change. Must agree with create_run and settle_attempt.
  SELECT array_agg(s.id), array_agg(s.bytes) INTO v_ids, v_sizes FROM (
    SELECT r.id, octet_length(r.input::text) + r.total::bigint * 4096 + coalesce((
      SELECT sum(octet_length(k.output::text)) FROM relay.task_runs k
      WHERE k.tenant_id = p_tenant AND k.run_id = r.id), 0) AS bytes
    FROM relay.workflow_runs r
    WHERE r.tenant_id = p_tenant AND r.id = ANY (p_runs) AND r.finished_at < v_before) AS s;

  -- 3. The tenant, then the runs.
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  v_runs := ARRAY(
    SELECT r.id FROM relay.workflow_runs r
    WHERE r.tenant_id = p_tenant AND r.id = ANY (v_ids)
      AND NOT EXISTS (SELECT 1 FROM relay.idempotency_keys k
        WHERE k.tenant_id = p_tenant AND k.run_id = r.id)
    ORDER BY r.id FOR UPDATE);
  IF cardinality(v_runs) = 0 THEN
    RETURN QUERY SELECT 0, 0, 0::bigint;
    RETURN;
  END IF;

  DELETE FROM relay.task_edges e WHERE e.tenant_id = p_tenant AND e.run_id = ANY (v_runs);
  DELETE FROM relay.task_attempts a USING relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.run_id = ANY (v_runs)
    AND a.tenant_id = p_tenant AND a.task_id = k.id;
  DELETE FROM relay.run_events e WHERE e.tenant_id = p_tenant AND e.run_id = ANY (v_runs);
  DELETE FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.run_id = ANY (v_runs);
  GET DIAGNOSTICS v_tasks = ROW_COUNT;
  DELETE FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = ANY (v_runs);

  SELECT sum(s.size) INTO STRICT v_bytes FROM unnest(v_ids, v_sizes) AS s (id, size)
  WHERE s.id = ANY (v_runs);
  -- Never below zero: a mistake in the count must not keep old data forever.
  UPDATE relay.tenant_runtime t SET run_bytes = greatest(t.run_bytes - v_bytes, 0)
  WHERE t.tenant_id = p_tenant;
  INSERT INTO relay.audit_events
    (tenant_id, actor_kind, action, resource_type, outcome, details)
  VALUES (p_tenant, 'system', 'run.purge', 'run', 'ALLOWED', jsonb_build_object(
    'olderThanDays', p_days, 'runs', cardinality(v_runs), 'bytes', v_bytes,
    'runIds', to_jsonb(v_runs)));
  RETURN QUERY SELECT cardinality(v_runs), v_tasks, v_bytes;
END $$;

---------------------------------------------------------------- everything else

-- Removes at most `p_limit` rows of each kind. It takes no tenant's lock, and skips what somebody
-- else is using. Removing audit events leaves an audit event.
CREATE FUNCTION relay.purge_expired(p_run_days integer, p_audit_days integer, p_limit integer)
  RETURNS TABLE (idempotency_keys integer, sessions integer, firings integer, audit_events integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_limit integer := least(p_limit, 1000);
  v_keys integer;
  v_sessions integer;
  v_firings integer;
  v_events integer;
BEGIN
  IF p_run_days IS NULL OR p_run_days < 1 OR p_audit_days IS NULL OR p_audit_days < 30 THEN
    RAISE EXCEPTION 'history is kept for at least a day, and audit events for 30 days'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM relay.idempotency_keys d
  WHERE (d.tenant_id, d.actor_id, d.operation, d.key) IN (
    SELECT k.tenant_id, k.actor_id, k.operation, k.key FROM relay.idempotency_keys k
    WHERE k.expires_at <= v_now ORDER BY k.expires_at LIMIT v_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_keys = ROW_COUNT;

  DELETE FROM relay.user_sessions d WHERE d.id_hash IN (
    SELECT s.id_hash FROM relay.user_sessions s
    WHERE s.expires_at <= v_now ORDER BY s.expires_at LIMIT v_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_sessions = ROW_COUNT;

  -- A firing that still waits is work, however old it is.
  DELETE FROM relay.schedule_firings d
  WHERE (d.tenant_id, d.schedule_id, d.scheduled_at) IN (
    SELECT f.tenant_id, f.schedule_id, f.scheduled_at FROM relay.schedule_firings f
    WHERE f.status <> 'PENDING' AND f.scheduled_at < v_now - make_interval(days => p_run_days)
    ORDER BY f.scheduled_at LIMIT v_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_firings = ROW_COUNT;

  WITH removed AS (
    DELETE FROM relay.audit_events d WHERE (d.tenant_id, d.id) IN (
      SELECT a.tenant_id, a.id FROM relay.audit_events a
      WHERE a.at < v_now - make_interval(days => p_audit_days)
      ORDER BY a.at LIMIT v_limit FOR UPDATE SKIP LOCKED)
    RETURNING d.tenant_id, d.at
  ), noted AS (
    INSERT INTO relay.audit_events
      (tenant_id, actor_kind, action, resource_type, outcome, details)
    SELECT r.tenant_id, 'system', 'audit.purge', 'audit_event', 'ALLOWED', jsonb_build_object(
      'olderThanDays', p_audit_days, 'events', count(*), 'from', min(r.at), 'to', max(r.at))
    FROM removed r GROUP BY r.tenant_id
  )
  SELECT count(*) INTO v_events FROM removed;

  RETURN QUERY SELECT v_keys, v_sessions, v_firings, v_events;
END $$;

ALTER FUNCTION relay.old_runs OWNER TO relay_engine;
ALTER FUNCTION relay.purge_runs OWNER TO relay_engine;
ALTER FUNCTION relay.purge_expired OWNER TO relay_engine;
REVOKE EXECUTE ON FUNCTION relay.old_runs, relay.purge_runs, relay.purge_expired FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay.old_runs, relay.purge_runs, relay.purge_expired
  TO relay_scheduler;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
