-- Up Migration
-- Identity, tenants and audit. See docs/adr/0005-tenancy-auth-rls.md.

-- A function's owner needs CREATE on its schema. Withdrawn at the end of this migration.
GRANT CREATE ON SCHEMA relay TO relay_engine;

-- Empty when no tenant is set, and then every policy below matches nothing.
CREATE FUNCTION relay.current_tenant() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT nullif(current_setting('app.tenant_id', true), '')::uuid $$;
GRANT EXECUTE ON FUNCTION relay.current_tenant() TO relay_api, relay_engine;

---------------------------------------------------------------- people (not tenant data)

CREATE TABLE relay.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 500),
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  email text CHECK (length(email) <= 320),
  display_name text CHECK (length(display_name) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_login_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (issuer, subject)
);

CREATE TABLE relay.user_sessions (
  id_hash bytea PRIMARY KEY CHECK (length(id_hash) = 32),
  user_id uuid NOT NULL REFERENCES relay.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX user_sessions_user ON relay.user_sessions (user_id);
CREATE INDEX user_sessions_expiry ON relay.user_sessions (expires_at);

---------------------------------------------------------------- tenants

CREATE TABLE relay.tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  created_by uuid NOT NULL REFERENCES relay.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX tenants_creator ON relay.tenants (created_by);

CREATE TABLE relay.memberships (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  user_id uuid NOT NULL REFERENCES relay.users,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX memberships_user ON relay.memberships (user_id);

CREATE TABLE relay.api_tokens (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  token_hash bytea NOT NULL UNIQUE CHECK (length(token_hash) = 32),
  scopes text[] NOT NULL CHECK (
    cardinality(scopes) > 0
    AND scopes <@ ARRAY['workflow:read', 'workflow:write', 'run:read', 'run:write']
  ),
  created_by uuid NOT NULL REFERENCES relay.users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (expires_at > created_at)
);

CREATE TABLE relay.tenant_limits (
  tenant_id uuid PRIMARY KEY REFERENCES relay.tenants,
  max_active_tasks integer NOT NULL DEFAULT 50 CHECK (max_active_tasks > 0),
  max_open_runs integer NOT NULL DEFAULT 1000 CHECK (max_open_runs > 0),
  max_ready_tasks integer NOT NULL DEFAULT 10000 CHECK (max_ready_tasks > 0)
);

-- One row per tenant. It is locked first by every run transition (ADR 0004).
CREATE TABLE relay.tenant_runtime (
  tenant_id uuid PRIMARY KEY REFERENCES relay.tenants,
  active_tasks integer NOT NULL DEFAULT 0 CHECK (active_tasks >= 0),
  open_runs integer NOT NULL DEFAULT 0 CHECK (open_runs >= 0),
  ready_tasks integer NOT NULL DEFAULT 0 CHECK (ready_tasks >= 0),
  last_claimed_at timestamptz NOT NULL DEFAULT clock_timestamp()
) WITH (fillfactor = 50);

CREATE TABLE relay.audit_events (
  tenant_id uuid NOT NULL REFERENCES relay.tenants,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'token', 'system')),
  actor_id uuid,
  action text NOT NULL CHECK (length(action) BETWEEN 1 AND 100),
  resource_type text NOT NULL CHECK (length(resource_type) BETWEEN 1 AND 50),
  resource_id text CHECK (length(resource_id) <= 200),
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED')),
  request_id text CHECK (length(request_id) <= 64),
  details jsonb NOT NULL DEFAULT '{}' CHECK (pg_column_size(details) <= 8192),
  PRIMARY KEY (tenant_id, id),
  CHECK ((actor_kind = 'system') = (actor_id IS NULL))
);
CREATE INDEX audit_events_history ON relay.audit_events (tenant_id, at DESC, id DESC);

---------------------------------------------------------------- row-level security

ALTER TABLE relay.tenants ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON relay.tenants TO relay_api
  USING (id = (SELECT relay.current_tenant()));
CREATE POLICY engine_access ON relay.tenants TO relay_engine USING (true) WITH CHECK (true);

DO $$
DECLARE
  target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'memberships', 'api_tokens', 'tenant_limits', 'tenant_runtime', 'audit_events'
  ] LOOP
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

---------------------------------------------------------------- privileges

GRANT SELECT ON relay.tenants, relay.memberships, relay.tenant_limits, relay.tenant_runtime,
  relay.audit_events TO relay_api;
GRANT INSERT, DELETE, UPDATE (role) ON relay.memberships TO relay_api;
-- The hash column is left out, so the API cannot read it back.
GRANT SELECT (tenant_id, id, name, scopes, created_by, created_at, expires_at, revoked_at)
  ON relay.api_tokens TO relay_api;
GRANT INSERT, UPDATE (revoked_at) ON relay.api_tokens TO relay_api;
-- Insert only: audit history cannot be changed or removed by the API.
GRANT INSERT ON relay.audit_events TO relay_api;

GRANT SELECT, INSERT, UPDATE ON relay.users, relay.user_sessions TO relay_engine;
GRANT SELECT, INSERT ON relay.tenants, relay.memberships, relay.tenant_limits,
  relay.tenant_runtime, relay.audit_events TO relay_engine;
GRANT SELECT ON relay.api_tokens TO relay_engine;

---------------------------------------------------------------- functions
-- These run before a tenant is known, so row-level security cannot apply. Each one does a
-- single narrow lookup. The API role has no direct access to users or sessions.

CREATE FUNCTION relay.login_user(
  p_issuer text, p_subject text, p_email text, p_display_name text,
  p_session_hash bytea, p_session_seconds integer
) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user uuid;
BEGIN
  INSERT INTO relay.users AS u (issuer, subject, email, display_name)
  VALUES (p_issuer, p_subject, p_email, p_display_name)
  ON CONFLICT (issuer, subject) DO UPDATE
    SET email = excluded.email, display_name = excluded.display_name,
        last_login_at = clock_timestamp()
  RETURNING u.id INTO v_user;
  INSERT INTO relay.user_sessions (id_hash, user_id, expires_at)
  VALUES (p_session_hash, v_user, clock_timestamp() + make_interval(secs => p_session_seconds));
  RETURN v_user;
END $$;

CREATE FUNCTION relay.authenticate_session(p_hash bytea)
  RETURNS TABLE (user_id uuid, email text, display_name text, expires_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.email, u.display_name, s.expires_at
  FROM relay.user_sessions s JOIN relay.users u ON u.id = s.user_id
  WHERE s.id_hash = p_hash AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
$$;

CREATE FUNCTION relay.revoke_session(p_hash bytea) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE relay.user_sessions SET revoked_at = clock_timestamp()
  WHERE id_hash = p_hash AND revoked_at IS NULL
$$;

CREATE FUNCTION relay.authenticate_token(p_hash bytea)
  RETURNS TABLE (tenant_id uuid, token_id uuid, scopes text[])
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.tenant_id, t.id, t.scopes FROM relay.api_tokens t
  WHERE t.token_hash = p_hash AND t.revoked_at IS NULL AND t.expires_at > clock_timestamp()
$$;

CREATE FUNCTION relay.user_tenants(p_user uuid)
  RETURNS TABLE (tenant_id uuid, name text, role text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT t.id, t.name, m.role
  FROM relay.memberships m JOIN relay.tenants t ON t.id = m.tenant_id
  WHERE m.user_id = p_user ORDER BY t.name, t.id LIMIT 100
$$;

CREATE FUNCTION relay.create_tenant(p_user uuid, p_name text, p_request_id text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_tenant uuid;
BEGIN
  -- Serializes one user's requests, so the limit below cannot be raced.
  PERFORM 1 FROM relay.users WHERE id = p_user FOR UPDATE;
  IF (SELECT count(*) FROM relay.tenants WHERE created_by = p_user) >= 10 THEN
    RAISE EXCEPTION 'tenant limit reached' USING ERRCODE = 'RL001';
  END IF;
  INSERT INTO relay.tenants (name, created_by) VALUES (p_name, p_user) RETURNING id INTO v_tenant;
  INSERT INTO relay.memberships (tenant_id, user_id, role) VALUES (v_tenant, p_user, 'owner');
  INSERT INTO relay.tenant_limits (tenant_id) VALUES (v_tenant);
  INSERT INTO relay.tenant_runtime (tenant_id) VALUES (v_tenant);
  INSERT INTO relay.audit_events
    (tenant_id, actor_kind, actor_id, action, resource_type, resource_id, outcome, request_id)
  VALUES (v_tenant, 'user', p_user, 'tenant.create', 'tenant', v_tenant::text, 'ALLOWED',
    p_request_id);
  RETURN v_tenant;
END $$;

-- Names and email addresses of the current tenant's members only.
CREATE FUNCTION relay.member_profiles()
  RETURNS TABLE (user_id uuid, email text, display_name text, role text, created_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.email, u.display_name, m.role, m.created_at
  FROM relay.memberships m JOIN relay.users u ON u.id = m.user_id
  WHERE m.tenant_id = relay.current_tenant() ORDER BY m.created_at, u.id LIMIT 500
$$;

DO $$
DECLARE
  target regprocedure;
BEGIN
  FOR target IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'relay'::regnamespace AND p.prosecdef
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO relay_engine', target);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO relay_api', target);
  END LOOP;
END $$;

REVOKE CREATE ON SCHEMA relay FROM relay_engine;
