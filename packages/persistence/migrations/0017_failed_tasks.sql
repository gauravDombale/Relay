-- Up Migration
-- For the list of a tenant's failed tasks, the latest first. It holds only failed tasks, so other
-- tasks cost nothing here.
CREATE INDEX task_runs_failed ON relay.task_runs (tenant_id, finished_at DESC, id DESC)
  WHERE state = 'FAILED';
