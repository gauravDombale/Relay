-- Up Migration
-- Pausing and resuming a run. See docs/low-level-design.md, sections 2 and 4.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Pausing hides the ready tasks of a run from claims. Attempts that are already running go on, and
-- what they make ready stays hidden: settle_attempt and promote_retries look at the run's status.
-- Resuming shows the ready tasks again. They keep `available_at`, so they keep their place in the
-- queue. A run that never started becomes QUEUED again.
-- Returns the status, and whether this call changed anything.
-- Errors: RL006 no such run, RL007 the run is ending or has ended.
--
-- It has the engine's rights, so it accepts only the tenant that the transaction is limited to,
-- as row-level security would.
CREATE FUNCTION relay.pause_run(p_tenant uuid, p_run uuid, p_paused boolean)
  RETURNS TABLE (status text, changed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_run relay.workflow_runs;
  v_status text;
BEGIN
  IF p_tenant IS DISTINCT FROM relay.current_tenant() THEN
    RAISE EXCEPTION 'wrong tenant' USING ERRCODE = '42501';
  END IF;
  IF p_paused IS NULL THEN
    RAISE EXCEPTION 'pause or resume' USING ERRCODE = '22023';
  END IF;
  -- Claims hold this lock too, so a claim commits either before the pause or finds nothing.
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO v_run FROM relay.workflow_runs r
  WHERE r.tenant_id = p_tenant AND r.id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such run' USING ERRCODE = 'RL006'; END IF;
  IF v_run.status NOT IN ('QUEUED', 'RUNNING', 'PAUSED') THEN
    RAISE EXCEPTION 'the run is ending or has ended' USING ERRCODE = 'RL007';
  ELSIF (v_run.status = 'PAUSED') = p_paused THEN
    RETURN QUERY SELECT v_run.status, false;
    RETURN;
  END IF;

  PERFORM 1 FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run AND k.state = 'READY'
  ORDER BY k.id FOR UPDATE;
  UPDATE relay.task_runs k SET claimable = NOT p_paused
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run AND k.state = 'READY';
  v_status := CASE
    WHEN p_paused THEN 'PAUSED'
    WHEN v_run.started_at IS NULL THEN 'QUEUED'
    ELSE 'RUNNING'
  END;
  PERFORM relay.append_events(p_tenant, p_run, jsonb_build_array(jsonb_build_object(
    'type', CASE WHEN p_paused THEN 'RUN_PAUSED' ELSE 'RUN_RESUMED' END,
    'payload', '{}'::jsonb)), clock_timestamp());
  UPDATE relay.workflow_runs r SET status = v_status
  WHERE r.tenant_id = p_tenant AND r.id = p_run;
  RETURN QUERY SELECT v_status, true;
END $$;
ALTER FUNCTION relay.pause_run OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.pause_run TO relay_api;

-- As in 0009, and now also for pause and resume. The signature is the same, so the previous version
-- of the API keeps working.
--
-- Changes a run on behalf of a person or token. Like start_run, it has the caller's rights, sets
-- the tenant itself, and is one statement and one commit (ADR 0004). Repeating a control that has
-- already taken effect changes nothing and is not audited again.
-- Errors: RL003 not allowed, and those of the control itself.
CREATE OR REPLACE FUNCTION relay.control_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_run uuid, p_control text, p_reason text
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_result record;
BEGIN
  IF p_control IS NULL OR p_control NOT IN ('pause', 'resume', 'cancel') THEN
    RAISE EXCEPTION 'unknown control' USING ERRCODE = '22023';
  ELSIF p_control <> 'cancel' AND p_reason IS NOT NULL THEN
    RAISE EXCEPTION 'only a cancel has a reason' USING ERRCODE = '22023';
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
    RAISE EXCEPTION 'not allowed to control runs' USING ERRCODE = 'RL003';
  END IF;

  IF p_control = 'cancel' THEN
    SELECT * INTO STRICT v_result FROM relay.cancel_run(p_tenant, p_run, p_reason);
  ELSE
    SELECT * INTO STRICT v_result FROM relay.pause_run(p_tenant, p_run, p_control = 'pause');
  END IF;
  IF v_result.changed THEN
    INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
      resource_id, outcome, request_id, details)
    VALUES (p_tenant, p_actor_kind, p_actor, 'run.' || p_control, 'run', p_run::text, 'ALLOWED',
      p_request_id, jsonb_build_object('status', v_result.status));
  END IF;
  RETURN v_result.status;
END $$;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
