-- Up Migration
-- What the scheduler must know to warn about old or damaged backups, and what has to happen before
-- Relay may work on a restored database. See docs/low-level-design.md, sections 11 and 12.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- One row, written by the backup program as the database's administrator. It says nothing about any
-- tenant. Without the row, and without archiving, this system has no backups and nothing to report.
CREATE TABLE relay.backup_state (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  last_backup_at timestamptz,
  checked_at timestamptz,
  damaged boolean NOT NULL DEFAULT false
);
GRANT SELECT ON relay.backup_state TO relay_engine;

-- No row, or one. An age is infinite if the thing has never happened, so that it also raises the
-- alert. `archive_ms` is how much work would be lost if the database disappeared now.
CREATE FUNCTION relay.backup_status() RETURNS TABLE (
  backup_ms double precision, check_ms double precision, archive_ms double precision,
  damaged boolean
)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH clock AS MATERIALIZED (SELECT clock_timestamp() AS now)
  SELECT
    -- `greatest` ignores NULL, so the missing age must be replaced first.
    greatest(0, coalesce(extract(epoch FROM c.now - b.last_backup_at) * 1000, 'Infinity')),
    greatest(0, coalesce(extract(epoch FROM c.now - b.checked_at) * 1000, 'Infinity')),
    -- After a crash, PostgreSQL forgets when it last archived something, and begins to count anew.
    greatest(0, coalesce(extract(epoch FROM
      c.now - coalesce(a.last_archived_time, a.stats_reset)) * 1000, 'Infinity')),
    coalesce(b.damaged, false)
  FROM clock c CROSS JOIN pg_stat_archiver a LEFT JOIN relay.backup_state b ON true
  WHERE b.id IS NOT NULL OR current_setting('archive_mode') <> 'off'
$$;
ALTER FUNCTION relay.backup_status OWNER TO relay_engine;
REVOKE EXECUTE ON FUNCTION relay.backup_status FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay.backup_status TO relay_scheduler;

-- Called once by the administrator after a restore, before any program of Relay starts.
--
-- The last minutes before the loss are missing. In that time, a NON_IDEMPOTENT task may have run
-- that now looks as if it had not. Nobody can know, so its run is paused until a person decides.
-- A person who signed out in that time would be signed in again, so all sessions end.
-- Returns the runs that it paused. Calling it again changes nothing.
CREATE FUNCTION relay.after_restore() RETURNS TABLE (tenant_id uuid, run_id uuid)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_run record;
BEGIN
  UPDATE relay.user_sessions SET revoked_at = clock_timestamp() WHERE revoked_at IS NULL;
  FOR v_run IN
    SELECT r.tenant_id, r.id FROM relay.workflow_runs r
    WHERE r.status IN ('QUEUED', 'RUNNING') AND EXISTS (
      SELECT 1 FROM relay.task_runs k
      WHERE k.tenant_id = r.tenant_id AND k.run_id = r.id
        AND k.effect_class = 'NON_IDEMPOTENT' AND k.state IN ('BLOCKED', 'READY', 'RETRY_WAIT'))
    ORDER BY r.tenant_id, r.id
  LOOP
    PERFORM set_config('app.tenant_id', v_run.tenant_id::text, true);
    PERFORM 1 FROM relay.pause_run(v_run.tenant_id, v_run.id, true);
    INSERT INTO relay.audit_events (tenant_id, actor_kind, action, resource_type, resource_id,
      outcome, details)
    VALUES (v_run.tenant_id, 'system', 'run.pause', 'run', v_run.id::text, 'ALLOWED',
      '{"reason": "RESTORED"}');
    RETURN QUERY SELECT v_run.tenant_id, v_run.id;
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION relay.after_restore FROM PUBLIC;
REVOKE CREATE ON SCHEMA relay FROM relay_engine;
