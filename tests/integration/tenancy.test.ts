import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { createPool, migrate, withTenant, type Pool } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { startDatabase, type TestDatabase } from '@relay/test-support';

const logger = createLogger({
  service: 'test',
  level: 'error',
  destination: { write: () => undefined },
});
const denied = { code: '42501' };
const tenantTables = [
  'memberships',
  'api_tokens',
  'tenant_limits',
  'tenant_runtime',
  'audit_events',
];

let database: TestDatabase;
let pool: Pool; // One connection, so every test reuses the previous test's connection.
let userA: string;
let userB: string;
let tenantA: string;
let tenantB: string;

async function login(subject: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "SELECT relay.login_user('https://issuer.test', $1, $2, $1, $3, 3600) AS id",
    [subject, `${subject}@example.test`, randomBytes(32)],
  );
  return result.rows[0]?.id ?? assert.fail();
}

async function createTenant(user: string, name: string): Promise<string> {
  const result = await pool.query<{ id: string }>(
    "SELECT relay.create_tenant($1, $2, 'request-1') AS id",
    [user, name],
  );
  return result.rows[0]?.id ?? assert.fail();
}

before(async () => {
  database = await startDatabase();
  await migrate(database.config('migrator'), logger);
  pool = createPool(database.config('api', { poolMax: 1 }), 'relay-test', logger);
  userA = await login('ana');
  userB = await login('ben');
  tenantA = await createTenant(userA, 'A');
  tenantB = await createTenant(userB, 'B');
  for (const tenant of [tenantA, tenantB]) {
    await withTenant(pool, tenant, (client) =>
      client.query(
        `INSERT INTO relay.api_tokens (tenant_id, name, token_hash, scopes, created_by, expires_at)
         VALUES ($1, 't', $2, '{run:read}', $3, now() + interval '1 day')`,
        [tenant, randomBytes(32), userA],
      ),
    );
  }
});
after(async () => {
  await pool.end();
  await database.stop();
});

describe('every tenant table, including ones added later', () => {
  it('forces row-level security for the API role', async () => {
    const unprotected = await database.admin(`
      SELECT c.relname FROM pg_class c
      WHERE c.relnamespace = 'relay'::regnamespace AND c.relkind IN ('r', 'p')
        AND (c.relname = 'tenants' OR EXISTS (
          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'))
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity AND EXISTS (
          SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation'))`);
    assert.deepEqual(unprotected.rows, []);
  });

  it('includes the tenant in its primary key and in links to other tenant tables', async () => {
    const weak = await database.admin(`
      WITH tenant_tables AS (
        SELECT attrelid AS oid, attnum FROM pg_attribute
        WHERE attname = 'tenant_id' AND attrelid IN (
          SELECT oid FROM pg_class
          WHERE relnamespace = 'relay'::regnamespace AND relkind IN ('r', 'p')))
      SELECT conrelid::regclass::text AS source, conname FROM pg_constraint c
      JOIN tenant_tables t ON t.oid = c.conrelid
      WHERE (c.contype = 'p' AND NOT t.attnum = ANY (c.conkey))
         OR (c.contype = 'f' AND c.confrelid IN (SELECT oid FROM tenant_tables)
             AND NOT t.attnum = ANY (c.conkey))`);
    assert.deepEqual(weak.rows, []);
  });

  it('is unreachable for workers and schedulers', async () => {
    const grants = await database.admin(`
      SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema = 'relay' AND grantee IN ('relay_worker', 'relay_scheduler', 'PUBLIC')
        AND table_name <> 'schema_migrations'`);
    assert.deepEqual(grants.rows, []);
  });
});

describe('every database function', () => {
  it('has a fixed search path, and is closed to PUBLIC', async () => {
    const unsafe = await database.admin(`
      SELECT p.oid::regprocedure::text AS name FROM pg_proc p
      WHERE p.pronamespace IN ('relay'::regnamespace, 'demo_provider'::regnamespace)
        AND (p.proconfig IS NULL
          OR NOT p.proconfig::text LIKE '%search_path=pg_catalog, pg_temp%'
          OR has_function_privilege('public', p.oid, 'EXECUTE'))`);
    assert.deepEqual(unsafe.rows, []);
  });

  it('runs with raised rights only as relay_engine', async () => {
    const wrong = await database.admin(`
      SELECT p.oid::regprocedure::text AS name FROM pg_proc p
      WHERE p.pronamespace IN ('relay'::regnamespace, 'demo_provider'::regnamespace)
        AND p.prosecdef
        AND p.proowner <> 'relay_engine'::regrole`);
    assert.deepEqual(wrong.rows, []);
    const canCreate = await database.admin(
      `SELECT has_schema_privilege('relay_engine', 'relay', 'CREATE')
         OR has_schema_privilege('relay_engine', 'demo_provider', 'CREATE') AS yes`,
    );
    assert.equal(canCreate.rows[0]?.['yes'], false);
  });
});

describe('tenant isolation in the database', () => {
  it('shows nothing when no tenant is set', async () => {
    for (const table of ['tenants', ...tenantTables]) {
      const columns = table === 'api_tokens' ? 'id' : '*';
      assert.equal((await pool.query(`SELECT ${columns} FROM relay.${table}`)).rowCount, 0, table);
    }
    await assert.rejects(
      pool.query('INSERT INTO relay.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
        tenantA,
        userB,
        'owner',
      ]),
      denied,
    );
  });

  it("shows only the current tenant's rows, without any WHERE clause", async () => {
    for (const tenant of [tenantA, tenantB]) {
      await withTenant(pool, tenant, async (client) => {
        for (const table of tenantTables) {
          const rows = await client.query<{ tenant_id: string }>(
            `SELECT tenant_id FROM relay.${table}`,
          );
          assert.ok(rows.rows.length > 0, table);
          assert.ok(
            rows.rows.every((row) => row.tenant_id === tenant),
            table,
          );
        }
        assert.equal((await client.query('SELECT id FROM relay.tenants')).rowCount, 1);
      });
    }
  });

  it("cannot change or add another tenant's rows", async () => {
    await withTenant(pool, tenantA, async (client) => {
      const updates = [
        "UPDATE relay.memberships SET role = 'viewer' WHERE tenant_id = $1",
        'DELETE FROM relay.memberships WHERE tenant_id = $1',
        'UPDATE relay.api_tokens SET revoked_at = now() WHERE tenant_id = $1',
      ];
      for (const statement of updates) {
        assert.equal((await client.query(statement, [tenantB])).rowCount, 0, statement);
      }
    });
    await assert.rejects(
      withTenant(pool, tenantA, (client) =>
        client.query(
          "INSERT INTO relay.memberships (tenant_id, user_id, role) VALUES ($1, $2, 'owner')",
          [tenantB, userA],
        ),
      ),
      denied,
    );
  });

  it('forgets the tenant when the transaction ends, however it ends', async () => {
    const visible = async () => (await pool.query('SELECT id FROM relay.tenants')).rowCount;
    await withTenant(pool, tenantA, (client) => client.query('SELECT 1'));
    assert.equal(await visible(), 0);
    await assert.rejects(withTenant(pool, tenantA, (client) => client.query('SELECT 1 / 0')));
    assert.equal(await visible(), 0);
  });

  it('treats an invalid tenant as an error, not as "all tenants"', async () => {
    await assert.rejects(
      withTenant(pool, "' OR true --", (client) => client.query('SELECT id FROM relay.tenants')),
      { code: '22P02' },
    );
    await withTenant(pool, randomUUID(), async (client) => {
      assert.equal((await client.query('SELECT id FROM relay.tenants')).rowCount, 0);
    });
  });
});

describe('what the API role cannot do', () => {
  const forbidden = [
    'SELECT * FROM relay.users',
    'SELECT * FROM relay.user_sessions',
    'SELECT token_hash FROM relay.api_tokens',
    'UPDATE relay.audit_events SET outcome = outcome',
    'DELETE FROM relay.audit_events',
    'UPDATE relay.tenant_limits SET max_open_runs = 1000000',
    'INSERT INTO relay.tenants (name, created_by) VALUES (NULL, NULL)',
    'SET ROLE relay_engine',
    'ALTER TABLE relay.memberships DISABLE ROW LEVEL SECURITY',
  ];
  for (const statement of forbidden) {
    it(statement, async () => {
      await assert.rejects(
        withTenant(pool, tenantA, (client) => client.query(statement)),
        denied,
      );
    });
  }
});

describe('identity functions', () => {
  const session = (hash: Buffer) =>
    pool.query('SELECT * FROM relay.authenticate_session($1)', [hash]);

  it('accept a session until it is revoked or expires', async () => {
    const hash = randomBytes(32);
    const start = (seconds: number, value: Buffer) =>
      pool.query("SELECT relay.login_user('https://issuer.test', 'ana', NULL, NULL, $1, $2)", [
        value,
        seconds,
      ]);
    await start(3600, hash);
    assert.equal((await session(hash)).rowCount, 1);
    assert.equal((await session(randomBytes(32))).rowCount, 0);
    await pool.query('SELECT relay.revoke_session($1)', [hash]);
    assert.equal((await session(hash)).rowCount, 0);

    const expiring = randomBytes(32);
    await start(3600, expiring);
    await database.admin(
      `UPDATE relay.user_sessions SET created_at = now() - interval '2 hours',
         expires_at = now() - interval '1 second' WHERE id_hash = $1`,
      [expiring],
    );
    assert.equal((await session(expiring)).rowCount, 0);
  });

  it('accept a token until it is revoked or expires', async () => {
    const hash = createHash('sha256').update('token').digest();
    const lookup = () => pool.query('SELECT * FROM relay.authenticate_token($1)', [hash]);
    await withTenant(pool, tenantA, (client) =>
      client.query(
        `INSERT INTO relay.api_tokens (tenant_id, name, token_hash, scopes, created_by, expires_at)
         VALUES ($1, 'x', $2, '{run:write}', $3, now() + interval '1 day')`,
        [tenantA, hash, userA],
      ),
    );
    assert.partialDeepStrictEqual((await lookup()).rows, [{ tenant_id: tenantA }]);
    const change = (assignment: string) =>
      database.admin(`UPDATE relay.api_tokens SET ${assignment} WHERE token_hash = $1`, [hash]);
    await change(
      "created_at = now() - interval '2 days', expires_at = now() - interval '1 second'",
    );
    assert.equal((await lookup()).rowCount, 0);
    await change("expires_at = now() + interval '1 day', revoked_at = now()");
    assert.equal((await lookup()).rowCount, 0);
  });

  it('limit how many tenants one user can create, even at the same time', async () => {
    const user = await login('eve');
    const wide = createPool(database.config('api', { poolMax: 5 }), 'relay-test', logger);
    try {
      const attempts = await Promise.allSettled(
        Array.from({ length: 14 }, (_, i) =>
          wide.query("SELECT relay.create_tenant($1, $2, 'request-1')", [user, `t${i}`]),
        ),
      );
      assert.equal(attempts.filter((attempt) => attempt.status === 'fulfilled').length, 10);
    } finally {
      await wide.end();
    }
  });
});
