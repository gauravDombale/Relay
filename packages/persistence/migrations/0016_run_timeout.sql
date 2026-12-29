-- Up Migration
-- Ends runs that have passed their deadline, by cancelling them. See docs/low-level-design.md.
GRANT CREATE ON SCHEMA relay TO relay_engine;

CREATE INDEX workflow_runs_deadline ON relay.workflow_runs (deadline_at)
  WHERE finished_at IS NULL;

-- Open runs whose deadline has passed, the longest overdue first. At most 20 per tenant, so that
-- one tenant with many overdue runs cannot hide the others. A run that is being cancelled already
-- needs nothing more.
CREATE FUNCTION relay.overdue_runs(p_limit integer) RETURNS TABLE (tenant_id uuid, run_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH overdue AS (
    SELECT r.tenant_id, r.id, r.deadline_at,
      row_number() OVER (PARTITION BY r.tenant_id ORDER BY r.deadline_at, r.id) AS n
    FROM relay.workflow_runs r
    WHERE r.finished_at IS NULL AND r.deadline_at <= clock_timestamp() AND r.status <> 'CANCELLING'
  )
  SELECT o.tenant_id, o.id FROM overdue o WHERE o.n <= 20
  ORDER BY o.deadline_at, o.id LIMIT least(p_limit, 100)
$$;

-- Cancels one overdue run with the reason RUN_TIMEOUT, as the actor "system". Returns its new
-- status. Returns null, and changes nothing, if the run has ended, is being cancelled already or
-- is not overdue.
CREATE FUNCTION relay.expire_run(p_tenant uuid, p_run uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  -- No run of this tenant changes while this is locked, so the check still holds in cancel_run.
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM relay.workflow_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run
      AND r.finished_at IS NULL AND r.status <> 'CANCELLING'
      AND r.deadline_at <= clock_timestamp()) THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant::text, true); -- cancel_run requires it.
  SELECT c.status INTO STRICT v_status FROM relay.cancel_run(p_tenant, p_run, 'RUN_TIMEOUT') c;
  INSERT INTO relay.audit_events (tenant_id, actor_kind, action, resource_type, resource_id,
    outcome, details)
  VALUES (p_tenant, 'system', 'run.timeout', 'run', p_run::text, 'ALLOWED',
    jsonb_build_object('status', v_status));
  RETURN v_status;
END $$;

ALTER FUNCTION relay.overdue_runs OWNER TO relay_engine;
ALTER FUNCTION relay.expire_run OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.overdue_runs, relay.expire_run TO relay_scheduler;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
