-- Up Migration
-- Searching the runs of a tenant, and showing which workers there are.
-- See docs/low-level-design.md, sections 3 and 4.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Without these, a search for something rare reads the whole history. Runs that have not ended use
-- workflow_runs_open (0008).
CREATE INDEX workflow_runs_by_status
  ON relay.workflow_runs (tenant_id, status, created_at DESC, id DESC);
CREATE INDEX workflow_runs_by_workflow
  ON relay.workflow_runs (tenant_id, workflow_id, created_at DESC, id DESC);

-- For people only. Nothing decides by it: a claim needs no row here, and a lease alone says who
-- owns a task. Workers serve all tenants, so there is no tenant in it, and nothing about any.
CREATE TABLE relay.worker_instances (
  id uuid PRIMARY KEY,
  state text NOT NULL CHECK (state IN ('RUNNING', 'STOPPING', 'STOPPED')),
  slots integer NOT NULL CHECK (slots BETWEEN 1 AND 1000),
  handler_types text[] NOT NULL,
  handler_versions integer[] NOT NULL,
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  CHECK (cardinality(handler_types) = cardinality(handler_versions)),
  CHECK (cardinality(handler_types) <= 1000)
) WITH (fillfactor = 70);
ALTER TABLE relay.worker_instances ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY shared_status ON relay.worker_instances FOR SELECT TO relay_api USING (true);
CREATE POLICY engine_access ON relay.worker_instances TO relay_engine
  USING (true) WITH CHECK (true);
GRANT SELECT ON relay.worker_instances TO relay_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON relay.worker_instances TO relay_engine;

-- A worker says that it is there. It calls this again and again, so it changes one row and takes no
-- other lock. A worker that has stopped stays stopped, because its ID is never used again.
CREATE FUNCTION relay.report_worker(
  p_worker uuid, p_state text, p_slots integer, p_types text[], p_versions integer[]
) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
BEGIN
  UPDATE relay.worker_instances w SET state = p_state, last_seen_at = v_now
  WHERE w.id = p_worker AND w.state <> 'STOPPED';
  IF FOUND THEN RETURN; END IF;
  INSERT INTO relay.worker_instances
    (id, state, slots, handler_types, handler_versions, started_at, last_seen_at)
  VALUES (p_worker, p_state, p_slots, p_types, p_versions, v_now, v_now)
  ON CONFLICT DO NOTHING;
  -- Each start adds a row, so each start also removes some that nobody looks at any more.
  DELETE FROM relay.worker_instances w WHERE w.id IN (
    SELECT o.id FROM relay.worker_instances o WHERE o.last_seen_at < v_now - interval '1 day'
    ORDER BY o.id LIMIT 100 FOR UPDATE SKIP LOCKED);
END $$;
ALTER FUNCTION relay.report_worker OWNER TO relay_engine;
REVOKE EXECUTE ON FUNCTION relay.report_worker FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay.report_worker TO relay_worker;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
