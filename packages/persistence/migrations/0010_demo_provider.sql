-- Up Migration
-- A stand-in for an external provider, for demonstrations and failure tests. It is not part of
-- the engine: it has its own schema, workers reach it over their own connections, and it commits
-- on its own. So an effect can happen here while Relay's record of it is lost, as with a real one.
CREATE SCHEMA demo_provider;
GRANT USAGE ON SCHEMA demo_provider TO relay_worker, relay_engine;
GRANT CREATE ON SCHEMA demo_provider TO relay_engine;

-- What the provider did. Keeps a hash of each request, because the content belongs to a tenant.
CREATE TABLE demo_provider.effects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation text NOT NULL CHECK (operation IN ('NOTIFY', 'CHARGE')),
  -- The key that Relay sent. It is the same for every attempt of a task.
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 300),
  request_hash bytea NOT NULL,
  -- How often this effect was asked for. Above 1 means that a repeat was recognized.
  requests integer NOT NULL DEFAULT 1 CHECK (requests > 0),
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX effects_notify_once ON demo_provider.effects (reference)
  WHERE operation = 'NOTIFY';
CREATE INDEX effects_reference ON demo_provider.effects (reference);
ALTER TABLE demo_provider.effects ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
CREATE POLICY engine_access ON demo_provider.effects TO relay_engine
  USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON demo_provider.effects TO relay_engine;

-- Recognizes a repeated key: the effect happens once, and every caller gets the same receipt.
-- Error: RL002 the key was used for a different request.
CREATE FUNCTION demo_provider.notify(p_key text, p_request jsonb)
  RETURNS TABLE (receipt uuid, duplicate boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_hash bytea := sha256(convert_to(p_request::text, 'UTF8'));
  v_effect demo_provider.effects;
BEGIN
  INSERT INTO demo_provider.effects AS e (operation, reference, request_hash)
  VALUES ('NOTIFY', p_key, v_hash)
  ON CONFLICT (reference) WHERE operation = 'NOTIFY' DO UPDATE SET requests = e.requests + 1
  RETURNING * INTO STRICT v_effect;
  IF v_effect.request_hash <> v_hash THEN
    RAISE EXCEPTION 'the key was used for another request' USING ERRCODE = 'RL002';
  END IF;
  RETURN QUERY SELECT v_effect.id, v_effect.requests > 1;
END $$;

-- Does not recognize repeats: every call is another charge. The reference is only noted, so that
-- a person can look up what happened.
CREATE FUNCTION demo_provider.charge(p_reference text, p_request jsonb) RETURNS uuid
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO demo_provider.effects (operation, reference, request_hash)
  VALUES ('CHARGE', p_reference, sha256(convert_to(p_request::text, 'UTF8'))) RETURNING id
$$;

ALTER FUNCTION demo_provider.notify OWNER TO relay_engine;
ALTER FUNCTION demo_provider.charge OWNER TO relay_engine;
GRANT EXECUTE ON FUNCTION demo_provider.notify, demo_provider.charge TO relay_worker;
REVOKE CREATE ON SCHEMA demo_provider FROM relay_engine;
