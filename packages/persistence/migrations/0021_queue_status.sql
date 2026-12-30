-- Up Migration
-- What operators need to see of the queue: how much waits, for how long, and what the scheduler
-- should have done already. For people and alerts only. See docs/low-level-design.md, section 11.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- One row for the whole system, without any ID, because metrics must not carry any.
--
-- `oldest_ms` counts only tasks that a worker could take right now. A task that waits for a limit of
-- its own tenant is as it should be, and must not wake anybody. It reads the oldest task of each
-- type and tenant through the index for claims, so its cost does not grow with the queue.
CREATE FUNCTION relay.queue_status() RETURNS TABLE (
  ready integer, active integer, oldest_ms double precision, late_runs_ms double precision,
  late_leases_ms double precision, late_retries_ms double precision,
  late_schedules_ms double precision
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH RECURSIVE clock AS MATERIALIZED (SELECT clock_timestamp() AS now),
  oldest AS (
    SELECT t.tenant_id, first.handler_type, first.handler_version, first.available_at
    FROM relay.tenant_runtime t
    JOIN relay.tenant_limits l ON l.tenant_id = t.tenant_id
    CROSS JOIN LATERAL (
      SELECT k.handler_type, k.handler_version, k.available_at FROM relay.task_runs k
      WHERE k.tenant_id = t.tenant_id AND k.state = 'READY' AND k.claimable
      ORDER BY k.handler_type, k.handler_version, k.available_at LIMIT 1) AS first
    WHERE t.ready_tasks > 0 AND t.active_tasks < l.max_active_tasks
    UNION ALL
    SELECT o.tenant_id, next.handler_type, next.handler_version, next.available_at
    FROM oldest o CROSS JOIN LATERAL (
      SELECT k.handler_type, k.handler_version, k.available_at FROM relay.task_runs k
      WHERE k.tenant_id = o.tenant_id AND k.state = 'READY' AND k.claimable
        AND (k.handler_type, k.handler_version) > (o.handler_type, o.handler_version)
      ORDER BY k.handler_type, k.handler_version, k.available_at LIMIT 1) AS next
  ), times AS (
    SELECT (SELECT min(o.available_at) FROM oldest o WHERE NOT EXISTS (
        SELECT 1 FROM relay.task_type_limits c
        WHERE c.tenant_id = o.tenant_id AND c.handler_type = o.handler_type AND c.max_active <= (
          SELECT count(*) FROM relay.task_runs k WHERE k.tenant_id = o.tenant_id
            AND k.handler_type = o.handler_type AND k.state = 'RUNNING'))) AS task,
      (SELECT min(r.deadline_at) FROM relay.workflow_runs r
        WHERE r.finished_at IS NULL AND r.status <> 'CANCELLING') AS run,
      (SELECT min(k.lease_expires_at) FROM relay.task_runs k WHERE k.state = 'RUNNING') AS lease,
      (SELECT min(k.available_at) FROM relay.task_runs k WHERE k.state = 'RETRY_WAIT') AS retry,
      (SELECT min(s.next_fire_at) FROM relay.workflow_schedules s
        WHERE s.next_fire_at IS NOT NULL) AS schedule
  ), tenants AS (
    SELECT coalesce(sum(t.ready_tasks), 0)::integer AS ready,
      coalesce(sum(t.active_tasks), 0)::integer AS active FROM relay.tenant_runtime t
  )
  -- `greatest` ignores what is missing, so nothing to do is 0 and not unknown.
  SELECT n.ready, n.active,
    greatest(0, extract(epoch FROM c.now - t.task) * 1000)::double precision,
    greatest(0, extract(epoch FROM c.now - t.run) * 1000)::double precision,
    greatest(0, extract(epoch FROM c.now - t.lease) * 1000)::double precision,
    greatest(0, extract(epoch FROM c.now - t.retry) * 1000)::double precision,
    greatest(0, extract(epoch FROM c.now - t.schedule) * 1000)::double precision
  FROM tenants n, times t, clock c
$$;

-- As in 0020, and it also tells how long each task waited, by the database's clock. The previous
-- version does not read the new column.
DROP FUNCTION relay.claim_tasks;
CREATE FUNCTION relay.claim_tasks(
  p_worker uuid, p_types text[], p_versions integer[], p_slots integer, p_lease_ms integer
) RETURNS TABLE (
  tenant_id uuid, run_id uuid, task_id uuid, node_id text, handler_type text,
  handler_version integer, effect_class text, attempt integer, fence bigint,
  lease_ms double precision, deadline_ms double precision, trace_context text,
  waited_ms double precision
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
      v_task.fence, v_task.lease_ms, v_task.deadline_ms, r.trace_context,
      -- The attempt began this long before its deadline.
      greatest(0, extract(epoch FROM k.attempt_deadline - k.available_at) * 1000
        - k.timeout_ms)::double precision
    FROM relay.task_runs k
    JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
    WHERE k.tenant_id = v_task.tenant_id AND k.id = v_task.task_id;
  END LOOP;
END $$;

ALTER FUNCTION relay.queue_status OWNER TO relay_engine;
ALTER FUNCTION relay.claim_tasks OWNER TO relay_engine;
REVOKE EXECUTE ON FUNCTION relay.queue_status, relay.claim_tasks FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay.queue_status TO relay_scheduler;
GRANT EXECUTE ON FUNCTION relay.claim_tasks TO relay_worker;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
