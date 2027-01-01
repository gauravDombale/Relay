import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createPool, isDatabaseReady, migrate } from '@relay/persistence';
import { startDatabase } from '@relay/test-support';
import { quiet } from '../support/engine.ts';

// A provider of managed databases gives nobody the rights of a superuser. The design for high
// availability needs such a database, so Relay must be able to set itself up without them.

const settings = ['log_min_error_statement=panic'];

it('Relay can be set up by an administrator who is not a superuser', async (t) => {
  const database = await startDatabase({ managed: true, settings });
  t.after(() => database.stop());
  const applied = await migrate(database.config('migrator'), quiet);
  assert.ok(applied.length > 0);
  for (const role of ['api', 'scheduler', 'worker'] as const) {
    const pool = createPool(database.config(role, { poolMax: 1 }), 'test', quiet);
    try {
      assert.equal(await isDatabaseReady(pool), true, role);
    } finally {
      await pool.end();
    }
  }
  const strong = await database.admin(
    `SELECT rolname FROM pg_roles WHERE (rolsuper OR rolbypassrls) AND rolname <> 'postgres'`,
  );
  assert.deepEqual(strong.rows, []);
  const owner = await database.admin(
    `SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'relay'`,
  );
  assert.deepEqual(owner.rows, [{ tableowner: 'relay_migrator' }]);
  // What the person with the provider's account calls after a restore.
  const { exitCode, output } = await database.container.exec([
    ...['psql', '-U', 'provider_admin', '-d', 'relay', '-Atc'],
    'SELECT count(*) FROM relay.after_restore()',
  ]);
  assert.equal(exitCode, 0, output);
});

it('the setup refuses a server that could log the passwords', async (t) => {
  const database = await startDatabase({ settings });
  t.after(() => database.stop());
  await database.admin('CREATE ROLE other_admin LOGIN CREATEDB CREATEROLE');
  const attempt = async () => {
    const { exitCode, output } = await database.container.exec([
      ...['env', 'POSTGRES_USER=other_admin', 'bash'],
      '/docker-entrypoint-initdb.d/10-roles.sh',
    ]);
    assert.notEqual(exitCode, 0);
    return output;
  };
  // With good settings it comes as far as the roles, which are already there.
  assert.match(await attempt(), /role "relay_engine" already exists/);
  await database.admin("ALTER ROLE other_admin SET log_min_error_statement = 'error'");
  assert.match(await attempt(), /the passwords may be logged/);
  await database.admin('ALTER ROLE other_admin RESET ALL');
  await database.admin("ALTER ROLE other_admin SET log_statement = 'ddl'");
  assert.match(await attempt(), /the passwords may be logged/);
});
