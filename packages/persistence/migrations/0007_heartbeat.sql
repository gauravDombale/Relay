-- Up Migration
-- What a worker needs while it owns a task: its input, and more time.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Extends a lease, never beyond the attempt's deadline. Locks only the task's own row, so it
-- cannot deadlock with anything. Returns EXTENDED, CANCEL_REQUESTED (also extended) or LOST.
CREATE FUNCTION relay.heartbeat_task(
  p_tenant uuid, p_task uuid, p_worker uuid, p_fence bigint, p_lease_ms integer
) RETURNS TABLE (result text, lease_ms double precision)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_task relay.task_runs;
  v_now timestamptz;
  v_expires timestamptz;
BEGIN
  IF p_lease_ms NOT BETWEEN 100 AND 300000 THEN
    RAISE EXCEPTION 'invalid lease' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_task FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.id = p_task FOR UPDATE;
  v_now := clock_timestamp();
  IF v_task.state IS DISTINCT FROM 'RUNNING' OR v_task.fence <> p_fence
    OR v_task.lease_owner <> p_worker OR v_task.lease_expires_at <= v_now THEN
    RETURN QUERY SELECT 'LOST', 0::double precision;
    RETURN;
  END IF;
  v_expires := least(v_now + p_lease_ms * interval '1 millisecond', v_task.attempt_deadline);
  UPDATE relay.task_runs k SET lease_expires_at = v_expires
  WHERE k.tenant_id = p_tenant AND k.id = p_task;
  -- Read without a lock. A cancel that commits a moment later is seen by the next heartbeat.
  RETURN QUERY SELECT
    CASE WHEN r.status = 'CANCELLING' THEN 'CANCEL_REQUESTED' ELSE 'EXTENDED' END,
    extract(epoch FROM v_expires - v_now)::double precision * 1000
  FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = v_task.run_id;
END $$;

-- The task's part of the published definition, the run input and the outputs it refers to.
-- Returns no row if the attempt no longer owns the task. Together the outputs may be 4 MiB,
-- because a worker holds several inputs in memory at once.
CREATE FUNCTION relay.load_task_input(p_tenant uuid, p_task uuid, p_worker uuid, p_fence bigint)
  RETURNS TABLE (node jsonb, run_input jsonb, outputs jsonb, too_large boolean)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH task AS (
    SELECT k.tenant_id, k.run_id, r.input, v.definition -> 'nodes' -> k.node_index AS node
    FROM relay.task_runs k
    JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
    JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
    WHERE k.tenant_id = p_tenant AND k.id = p_task AND k.state = 'RUNNING' AND k.fence = p_fence
      AND k.lease_owner = p_worker AND k.lease_expires_at > clock_timestamp()
  ), used AS (
    SELECT p.node_id, p.output, octet_length(p.output::text) AS bytes
    FROM task JOIN relay.task_runs p ON p.tenant_id = task.tenant_id AND p.run_id = task.run_id
    WHERE p.state = 'SUCCEEDED' AND p.node_id IN (
      SELECT field.value #>> '{$ref,node}' FROM jsonb_each(task.node -> 'input') AS field)
  ), size AS (
    SELECT coalesce(sum(bytes), 0) > 4194304 AS too_large FROM used
  )
  SELECT task.node, task.input,
    CASE WHEN size.too_large THEN '{}'::jsonb ELSE coalesce(
      (SELECT jsonb_object_agg(node_id, output) FROM used), '{}') END,
    size.too_large
  FROM task CROSS JOIN size
$$;

ALTER FUNCTION relay.heartbeat_task OWNER TO relay_engine;
ALTER FUNCTION relay.load_task_input OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.heartbeat_task, relay.load_task_input TO relay_worker;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
