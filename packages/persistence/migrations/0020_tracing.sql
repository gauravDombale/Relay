-- Up Migration
-- Each run keeps the trace of what started it, so that every attempt joins that trace, wherever and
-- whenever it runs. It is for people only: nothing in the engine reads it to decide anything.
-- See docs/low-level-design.md, section 10.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- A W3C `traceparent` in version 00. Empty for runs that the previous version starts.
ALTER TABLE relay.workflow_runs ADD COLUMN trace_context text;
ALTER TABLE relay.workflow_runs
  ADD CONSTRAINT workflow_runs_trace_context
    CHECK (trace_context ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$'),
  -- Set by the functions below for their own transaction. So creating a run stays as it was.
  ALTER COLUMN trace_context SET DEFAULT nullif(current_setting('app.trace_context', true), '');

---------------------------------------------------------------- what starts a run

-- As before, with the trace as one more argument. The old signatures stay for the previous version.
CREATE FUNCTION relay.start_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_version uuid, p_input jsonb, p_trace text
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM set_config('app.trace_context', coalesce(p_trace, ''), true);
  RETURN QUERY SELECT * FROM relay.start_run(p_tenant, p_actor_kind, p_actor, p_roles,
    p_request_id, p_key, p_request_hash, p_version, p_input);
END $$;

CREATE FUNCTION relay.rerun_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_key text, p_request_hash bytea, p_source uuid, p_mode text, p_acknowledged text[],
  p_trace text
) RETURNS TABLE (
  run_id uuid, workflow_id uuid, version_no integer, status text, created_at timestamptz,
  replayed boolean
)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM set_config('app.trace_context', coalesce(p_trace, ''), true);
  RETURN QUERY SELECT * FROM relay.rerun_run(p_tenant, p_actor_kind, p_actor, p_roles,
    p_request_id, p_key, p_request_hash, p_source, p_mode, p_acknowledged);
END $$;

CREATE FUNCTION relay.fire_schedule(
  p_tenant uuid, p_schedule uuid, p_revision integer, p_due timestamptz, p_fire_at timestamptz,
  p_next_at timestamptz, p_trace text
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM set_config('app.trace_context', coalesce(p_trace, ''), true);
  RETURN relay.fire_schedule(p_tenant, p_schedule, p_revision, p_due, p_fire_at, p_next_at);
END $$;

CREATE FUNCTION relay.retry_firing(p_tenant uuid, p_schedule uuid, p_trace text) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM set_config('app.trace_context', coalesce(p_trace, ''), true);
  RETURN relay.retry_firing(p_tenant, p_schedule);
END $$;

---------------------------------------------------------------- what runs an attempt

-- `claim_tasks` keeps its name and gets one more column, which the previous version does not read.
ALTER FUNCTION relay.claim_tasks RENAME TO take_tasks;
REVOKE EXECUTE ON FUNCTION relay.take_tasks FROM relay_worker;

CREATE FUNCTION relay.claim_tasks(
  p_worker uuid, p_types text[], p_versions integer[], p_slots integer, p_lease_ms integer
) RETURNS TABLE (
  tenant_id uuid, run_id uuid, task_id uuid, node_id text, handler_type text,
  handler_version integer, effect_class text, attempt integer, fence bigint,
  lease_ms double precision, deadline_ms double precision, trace_context text
)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_task record;
BEGIN
  -- Not a join: one statement sees the runs as they were when it began, and a run that was
  -- committed while the claim waited for a lock would then have no trace.
  FOR v_task IN
    SELECT * FROM relay.take_tasks(p_worker, p_types, p_versions, p_slots, p_lease_ms)
  LOOP
    RETURN QUERY SELECT v_task.tenant_id, v_task.run_id, v_task.task_id, v_task.node_id,
      v_task.handler_type, v_task.handler_version, v_task.effect_class, v_task.attempt,
      v_task.fence, v_task.lease_ms, v_task.deadline_ms, r.trace_context
    FROM relay.workflow_runs r WHERE r.tenant_id = v_task.tenant_id AND r.id = v_task.run_id;
  END LOOP;
END $$;

-- As in 0008, with the trace and the start of the lost attempt.
DROP FUNCTION relay.expired_leases;
CREATE FUNCTION relay.expired_leases(p_limit integer) RETURNS TABLE (
  tenant_id uuid, run_id uuid, task_id uuid, node_id text, attempt integer, fence bigint,
  effect_class text, retry jsonb, timed_out boolean, trace_context text,
  started_ms double precision
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH expired AS (
    SELECT k.*, row_number() OVER (PARTITION BY k.tenant_id ORDER BY k.lease_expires_at, k.id) AS n
    FROM relay.task_runs k WHERE k.state = 'RUNNING' AND k.lease_expires_at <= clock_timestamp()
  )
  SELECT k.tenant_id, k.run_id, k.id, k.node_id, k.attempt_count, k.fence, k.effect_class,
    v.definition -> 'nodes' -> k.node_index -> 'retry', k.lease_expires_at = k.attempt_deadline,
    r.trace_context, (
      SELECT extract(epoch FROM a.started_at)::double precision * 1000 FROM relay.task_attempts a
      WHERE a.tenant_id = k.tenant_id AND a.task_id = k.id AND a.attempt_no = k.attempt_count)
  FROM expired k
  JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
  JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
  WHERE k.n <= 20
  ORDER BY k.lease_expires_at, k.id LIMIT least(p_limit, 100)
$$;

ALTER FUNCTION relay.claim_tasks OWNER TO relay_engine;
ALTER FUNCTION relay.expired_leases OWNER TO relay_engine;
REVOKE EXECUTE ON FUNCTION relay.claim_tasks, relay.expired_leases,
  relay.start_run(uuid, text, uuid, text[], text, text, bytea, uuid, jsonb, text),
  relay.rerun_run(uuid, text, uuid, text[], text, text, bytea, uuid, text, text[], text),
  relay.fire_schedule(uuid, uuid, integer, timestamptz, timestamptz, timestamptz, text),
  relay.retry_firing(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay.claim_tasks TO relay_worker;
GRANT EXECUTE ON FUNCTION relay.expired_leases,
  relay.fire_schedule(uuid, uuid, integer, timestamptz, timestamptz, timestamptz, text),
  relay.retry_firing(uuid, uuid, text) TO relay_scheduler;
GRANT EXECUTE ON FUNCTION
  relay.start_run(uuid, text, uuid, text[], text, text, bytea, uuid, jsonb, text),
  relay.rerun_run(uuid, text, uuid, text[], text, text, bytea, uuid, text, text[], text)
  TO relay_api;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
