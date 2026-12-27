-- Up Migration
-- Workflow drafts and immutable published versions.

CREATE TABLE relay.workflows (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX workflows_history ON relay.workflows (tenant_id, created_at DESC, id DESC);

-- A draft may be incomplete or wrong. It is checked when it is published.
CREATE TABLE relay.workflow_drafts (
  tenant_id uuid NOT NULL,
  workflow_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, workflow_id),
  FOREIGN KEY (tenant_id, workflow_id) REFERENCES relay.workflows
);

CREATE TABLE relay.workflow_versions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL,
  version_no integer NOT NULL CHECK (version_no > 0),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  content_hash bytea NOT NULL CHECK (length(content_hash) = 32),
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, workflow_id, version_no),
  FOREIGN KEY (tenant_id, workflow_id) REFERENCES relay.workflows
);

-- Privileges already prevent this for the API. The trigger also stops the table's owner,
-- so a mistaken migration cannot rewrite what past runs executed.
CREATE FUNCTION relay.reject_change() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RAISE EXCEPTION '% is immutable', TG_TABLE_NAME USING ERRCODE = 'RL004';
END $$;
CREATE TRIGGER workflow_versions_immutable BEFORE UPDATE OR DELETE ON relay.workflow_versions
  FOR EACH ROW EXECUTE FUNCTION relay.reject_change();

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY['workflows', 'workflow_drafts', 'workflow_versions'] LOOP
    EXECUTE format(
      'ALTER TABLE relay.%I ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY', target);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON relay.%I TO relay_api
         USING (tenant_id = (SELECT relay.current_tenant()))
         WITH CHECK (tenant_id = (SELECT relay.current_tenant()))', target);
    EXECUTE format(
      'CREATE POLICY engine_access ON relay.%I TO relay_engine USING (true) WITH CHECK (true)',
      target);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON relay.workflows, relay.workflow_drafts, relay.workflow_versions
  TO relay_api;
GRANT UPDATE (revision, definition, updated_at) ON relay.workflow_drafts TO relay_api;
