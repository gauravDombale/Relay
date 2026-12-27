-- Up Migration
-- What the scheduler needs to recover lost attempts, release retries and check the counters.
-- Lists are read without locks. Every change locks one tenant and checks everything again, so
-- any number of schedulers may run at the same time.
GRANT CREATE ON SCHEMA relay TO relay_engine;

CREATE INDEX task_runs_retry ON relay.task_runs (available_at, tenant_id)
  WHERE state = 'RETRY_WAIT';
CREATE INDEX task_runs_lease ON relay.task_runs (lease_expires_at) WHERE state = 'RUNNING';
CREATE INDEX workflow_runs_open ON relay.workflow_runs (tenant_id, id) WHERE finished_at IS NULL;

-- Attempts whose lease has ended, oldest first. At most 20 per tenant, so that one tenant with
-- many lost attempts cannot hide the others.
--
-- A lease that ran up to the attempt's deadline means a timeout. This depends only on stored
-- values, so the answer does not change with the moment of the sweep.
CREATE FUNCTION relay.expired_leases(p_limit integer) RETURNS TABLE (
  tenant_id uuid, run_id uuid, task_id uuid, node_id text, attempt integer, fence bigint,
  effect_class text, retry jsonb, timed_out boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH expired AS (
    SELECT k.*, row_number() OVER (PARTITION BY k.tenant_id ORDER BY k.lease_expires_at, k.id) AS n
    FROM relay.task_runs k WHERE k.state = 'RUNNING' AND k.lease_expires_at <= clock_timestamp()
  )
  SELECT k.tenant_id, k.run_id, k.id, k.node_id, k.attempt_count, k.fence, k.effect_class,
    v.definition -> 'nodes' -> k.node_index -> 'retry', k.lease_expires_at = k.attempt_deadline
  FROM expired k
  JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
  JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
  WHERE k.n <= 20
  ORDER BY k.lease_expires_at, k.id LIMIT least(p_limit, 100)
$$;

-- Ends an attempt whose lease has ended. Returns false, and changes nothing, if the attempt was
-- extended, completed or already recovered in the meantime.
CREATE FUNCTION relay.settle_expired(
  p_tenant uuid, p_task uuid, p_fence bigint, p_next text, p_error jsonb, p_delay_ms integer
) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_run relay.workflow_runs;
  v_task relay.task_runs;
  v_now timestamptz;
BEGIN
  IF p_next IS NULL OR p_next NOT IN ('RETRY_WAIT', 'FAILED') OR p_error IS NULL
    OR (p_next = 'RETRY_WAIT') <> (p_delay_ms IS NOT NULL)
    OR p_delay_ms NOT BETWEEN 0 AND 3600000 OR octet_length(p_error::text) > 8192 THEN
    RAISE EXCEPTION 'invalid settlement' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO v_run FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = (
    SELECT k.run_id FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.id = p_task)
  FOR UPDATE;
  SELECT * INTO v_task FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.id = p_task FOR UPDATE;
  v_now := clock_timestamp();
  IF v_task.state IS DISTINCT FROM 'RUNNING' OR v_task.fence IS DISTINCT FROM p_fence
    OR v_task.lease_expires_at > v_now THEN
    RETURN false;
  END IF;
  PERFORM relay.settle_attempt(v_run, v_task,
    CASE WHEN v_task.lease_expires_at = v_task.attempt_deadline
      THEN 'TIMEOUT' ELSE 'LEASE_EXPIRED' END,
    p_next, NULL, p_error, p_delay_ms, v_now);
  RETURN true;
END $$;

-- Tenants with a retry that is due, the longest overdue first.
CREATE FUNCTION relay.tenants_with_due_retries(p_limit integer) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT k.tenant_id FROM relay.task_runs k
  WHERE k.state = 'RETRY_WAIT' AND k.available_at <= clock_timestamp()
  GROUP BY k.tenant_id ORDER BY min(k.available_at), k.tenant_id LIMIT least(p_limit, 100)
$$;

-- Makes due retries of one tenant ready. Returns how many. `available_at` keeps the time at
-- which the retry was due, so a late scheduler does not cost the task its place in the queue.
CREATE FUNCTION relay.promote_retries(p_tenant uuid, p_limit integer) RETURNS integer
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

  UPDATE relay.task_runs k SET state = 'READY', claimable = r.status <> 'PAUSED'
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
  END LOOP;
  UPDATE relay.tenant_runtime t SET ready_tasks = t.ready_tasks + cardinality(v_tasks)
  WHERE t.tenant_id = p_tenant;
  RETURN cardinality(v_tasks);
END $$;

-- Tenant IDs in order, for checking all tenants in batches.
CREATE FUNCTION relay.tenants_after(p_after uuid, p_limit integer) RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.tenant_id FROM relay.tenant_runtime t WHERE t.tenant_id > p_after
  ORDER BY t.tenant_id LIMIT least(p_limit, 100)
$$;

-- Compares the counters of one tenant's open runs with the rows they summarize, and looks for
-- runs that can never finish. It is one statement, so it sees one moment and needs no locks.
-- It repairs nothing. An empty result means that everything agrees.
CREATE FUNCTION relay.find_inconsistencies(p_tenant uuid)
  RETURNS TABLE (problem text, run_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH open_runs AS (
    SELECT r.* FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.finished_at IS NULL
  ), counted AS (
    SELECT r.id, count(k.id) AS total,
      count(*) FILTER (WHERE k.state = 'RUNNING') AS active,
      count(*) FILTER (WHERE k.state = 'READY') AS ready,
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
  SELECT DISTINCT 'PENDING_PARENTS', b.run_id FROM blocked b WHERE b.wrong
  UNION ALL
  SELECT 'TENANT_COUNTERS', NULL FROM relay.tenant_runtime t
  WHERE t.tenant_id = p_tenant AND (t.open_runs, t.active_tasks, t.ready_tasks) <> (
    SELECT count(*), coalesce(sum(c.active), 0), coalesce(sum(c.ready), 0) FROM counted c)
$$;

ALTER FUNCTION relay.expired_leases OWNER TO relay_engine;
ALTER FUNCTION relay.settle_expired OWNER TO relay_engine;
ALTER FUNCTION relay.tenants_with_due_retries OWNER TO relay_engine;
ALTER FUNCTION relay.promote_retries OWNER TO relay_engine;
ALTER FUNCTION relay.tenants_after OWNER TO relay_engine;
ALTER FUNCTION relay.find_inconsistencies OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.expired_leases, relay.settle_expired,
  relay.tenants_with_due_retries, relay.promote_retries, relay.tenants_after,
  relay.find_inconsistencies TO relay_scheduler;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
