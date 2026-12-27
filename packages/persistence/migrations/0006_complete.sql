-- Up Migration
-- Recording what happened to an attempt, and everything that follows from it.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Ends the current attempt of a RUNNING task. The caller holds the locks on the tenant, run and
-- task, and has checked that the attempt may still be ended. Not callable by any service.
--
-- `p_outcome` is what to record for the attempt. `p_next` is what the task becomes:
-- SUCCEEDED, RETRY_WAIT or FAILED. Two rules are enforced here even if the caller is wrong:
-- attempts are limited, and an uncertain NON_IDEMPOTENT effect is never repeated.
CREATE FUNCTION relay.settle_attempt(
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
          available_at = p_now, claimable = p_run.status <> 'PAUSED'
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
  UPDATE relay.tenant_runtime t
  SET active_tasks = t.active_tasks - 1, ready_tasks = t.ready_tasks + v_ready,
      open_runs = t.open_runs - (v_unfinished = 0)::integer
  WHERE t.tenant_id = p_run.tenant_id;
END $$;
GRANT EXECUTE ON FUNCTION relay.settle_attempt TO relay_engine;

-- Records a worker's result. Returns:
--   ACCEPTED          the result is committed
--   ALREADY_RECORDED  this worker recorded this attempt before, and the answer was lost
--   STALE             the attempt no longer owns the task; nothing changed
CREATE FUNCTION relay.complete_task(
  p_tenant uuid, p_task uuid, p_worker uuid, p_attempt integer, p_fence bigint,
  p_next text, p_output text, p_error jsonb, p_delay_ms integer
) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_run relay.workflow_runs;
  v_task relay.task_runs;
  v_now timestamptz;
BEGIN
  IF p_next NOT IN ('SUCCEEDED', 'RETRY_WAIT', 'FAILED')
    OR (p_next = 'SUCCEEDED') <> (p_output IS NOT NULL)
    OR (p_next = 'SUCCEEDED') <> (p_error IS NULL)
    OR (p_next = 'RETRY_WAIT') <> (p_delay_ms IS NOT NULL)
    OR p_delay_ms NOT BETWEEN 0 AND 3600000
    OR octet_length(p_output) > 262144 OR octet_length(p_error::text) > 8192 THEN
    RAISE EXCEPTION 'invalid completion' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO v_run FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = (
    SELECT k.run_id FROM relay.task_runs k WHERE k.tenant_id = p_tenant AND k.id = p_task)
  FOR UPDATE;
  SELECT * INTO v_task FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.id = p_task FOR UPDATE;
  v_now := clock_timestamp(); -- After the locks: a wait may have outlived the lease.

  IF v_task.state = 'RUNNING' AND v_task.fence = p_fence AND v_task.attempt_count = p_attempt
    AND v_task.lease_owner = p_worker AND v_task.lease_expires_at > v_now THEN
    PERFORM relay.settle_attempt(v_run, v_task,
      CASE WHEN p_next = 'SUCCEEDED' THEN 'SUCCEEDED' ELSE 'FAILED' END, p_next,
      p_output::jsonb, p_error, p_delay_ms, v_now);
    RETURN 'ACCEPTED';
  END IF;
  -- LEASE_EXPIRED and TIMEOUT were recorded by the scheduler, not by this worker.
  IF EXISTS (
    SELECT 1 FROM relay.task_attempts a
    WHERE a.tenant_id = p_tenant AND a.task_id = p_task AND a.attempt_no = p_attempt
      AND a.fence = p_fence AND a.worker_id = p_worker
      AND a.outcome IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
  ) THEN
    RETURN 'ALREADY_RECORDED';
  END IF;
  RETURN 'STALE';
END $$;

ALTER FUNCTION relay.complete_task OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.complete_task TO relay_worker;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
