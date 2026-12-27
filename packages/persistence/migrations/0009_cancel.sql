-- Up Migration
-- Cancelling a run. See docs/low-level-design.md, sections 2 and 4.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Gives up everything that has not started, and asks running attempts to stop. The run becomes
-- CANCELLED when the last of them has ended: at once if there are none, otherwise in
-- settle_attempt. Returns the status, and whether this call changed anything.
-- Errors: RL006 no such run, RL007 the run has already ended in another way.
--
-- It has the engine's rights, so it accepts only the tenant that the transaction is limited to,
-- as row-level security would.
CREATE FUNCTION relay.cancel_run(p_tenant uuid, p_run uuid, p_reason text)
  RETURNS TABLE (status text, changed boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_run relay.workflow_runs;
  v_now timestamptz;
  v_given_up integer;
  v_events jsonb;
  v_status text;
BEGIN
  IF p_tenant IS DISTINCT FROM relay.current_tenant() THEN
    RAISE EXCEPTION 'wrong tenant' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM relay.tenant_runtime t WHERE t.tenant_id = p_tenant FOR UPDATE;
  SELECT * INTO v_run FROM relay.workflow_runs r
  WHERE r.tenant_id = p_tenant AND r.id = p_run FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'no such run' USING ERRCODE = 'RL006'; END IF;
  IF v_run.status IN ('CANCELLING', 'CANCELLED') THEN
    RETURN QUERY SELECT v_run.status, false;
    RETURN;
  ELSIF v_run.finished_at IS NOT NULL THEN
    RAISE EXCEPTION 'the run has ended' USING ERRCODE = 'RL007';
  END IF;

  PERFORM 1 FROM relay.task_runs k
  WHERE k.tenant_id = p_tenant AND k.run_id = p_run
    AND k.state IN ('BLOCKED', 'READY', 'RETRY_WAIT')
  ORDER BY k.id FOR UPDATE;
  v_now := clock_timestamp();
  WITH given_up AS (
    UPDATE relay.task_runs k SET state = 'CANCELLED', finished_at = v_now
    WHERE k.tenant_id = p_tenant AND k.run_id = p_run
      AND k.state IN ('BLOCKED', 'READY', 'RETRY_WAIT')
    RETURNING k.id, k.node_id, k.node_index
  )
  SELECT count(*), coalesce(jsonb_agg(jsonb_build_object('type', 'TASK_CANCELLED', 'payload',
    jsonb_build_object('taskId', id, 'nodeId', node_id)) ORDER BY node_index), '[]')
  INTO v_given_up, v_events FROM given_up;
  v_events := '[{"type": "RUN_CANCELLING", "payload": {}}]'::jsonb || v_events;
  v_status := 'CANCELLING';
  IF v_run.active = 0 THEN
    v_status := 'CANCELLED';
    v_events := v_events || '[{"type": "RUN_CANCELLED", "payload": {}}]'::jsonb;
  END IF;

  -- Before the final update, because a finished run cannot change.
  PERFORM relay.append_events(p_tenant, p_run, v_events, v_now);
  UPDATE relay.workflow_runs r
  SET status = v_status, cancel_reason = p_reason, ready = 0,
      unfinished = r.unfinished - v_given_up,
      finished_at = CASE WHEN v_status = 'CANCELLED' THEN v_now END
  WHERE r.tenant_id = p_tenant AND r.id = p_run;
  UPDATE relay.tenant_runtime t
  SET ready_tasks = t.ready_tasks - v_run.ready,
      open_runs = t.open_runs - (v_status = 'CANCELLED')::integer
  WHERE t.tenant_id = p_tenant;
  RETURN QUERY SELECT v_status, true;
END $$;
ALTER FUNCTION relay.cancel_run OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION relay.cancel_run TO relay_api;

-- Changes a run on behalf of a person or token. Like start_run, it has the caller's rights, sets
-- the tenant itself, and is one statement and one commit (ADR 0004). Repeating a control that has
-- already taken effect changes nothing and is not audited again.
-- Errors: RL003 not allowed, and those of the control itself.
CREATE FUNCTION relay.control_run(
  p_tenant uuid, p_actor_kind text, p_actor uuid, p_roles text[], p_request_id text,
  p_run uuid, p_control text, p_reason text
) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_result record;
BEGIN
  IF p_control IS DISTINCT FROM 'cancel' THEN
    RAISE EXCEPTION 'unknown control' USING ERRCODE = '22023';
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

  SELECT * INTO STRICT v_result FROM relay.cancel_run(p_tenant, p_run, p_reason);
  IF v_result.changed THEN
    INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
      resource_id, outcome, request_id, details)
    VALUES (p_tenant, p_actor_kind, p_actor, 'run.' || p_control, 'run', p_run::text, 'ALLOWED',
      p_request_id, jsonb_build_object('status', v_result.status));
  END IF;
  RETURN v_result.status;
END $$;
GRANT EXECUTE ON FUNCTION relay.control_run TO relay_api;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
