import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createPool,
  isDatabaseReady,
  migrate,
  requiredMigration,
  TransactionAbortedError,
  withTransaction,
  type Pool,
} from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { startDatabase, type DatabaseRole, type TestDatabase } from '@relay/test-support';

const logger = createLogger({
  service: 'test',
  level: 'error',
  destination: { write: () => undefined },
});
const runtimeRoles: DatabaseRole[] = ['api', 'scheduler', 'worker'];
let database: TestDatabase;

before(async () => {
  database = await startDatabase();
});
after(async () => {
  await database.stop();
});

async function withPool(role: DatabaseRole, use: (pool: Pool) => Promise<void>): Promise<void> {
  const pool = createPool(database.config(role, { poolMax: 1 }), 'relay-test', logger);
  try {
    await use(pool);
  } finally {
    await pool.end();
  }
}

const count = async (table: string): Promise<unknown> =>
  (await database.admin(`SELECT count(*)::int AS n FROM relay.${table}`)).rows[0]?.['n'];

describe('migrations', () => {
  it('are required before the database counts as ready', async () => {
    await withPool('api', async (pool) => {
      await assert.rejects(isDatabaseReady(pool));
    });
  });

  it('apply once when two jobs start together', async () => {
    const results = await Promise.all([
      migrate(database.config('migrator'), logger),
      migrate(database.config('migrator'), logger),
    ]);
    assert.ok(results.some((names) => names.length === 0));
    // Not that it is the newest: a later version runs this test with its own migrations, too.
    assert.ok(results.flat().includes(requiredMigration));
    assert.equal(await count('schema_migrations'), results.flat().length);
  });

  it('make the database ready for every runtime role', async () => {
    for (const role of runtimeRoles) {
      await withPool(role, async (pool) => {
        assert.equal(await isDatabaseReady(pool), true, role);
      });
    }
  });

  it('leave nothing behind when one fails', async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-migrations-'));
    t.after(() => {
      rmSync(directory, { recursive: true });
    });
    cpSync('packages/persistence/migrations', directory, { recursive: true });
    writeFileSync(join(directory, '9998_good.sql'), 'CREATE TABLE relay.first (id int);');
    writeFileSync(
      join(directory, '9999_bad.sql'),
      'CREATE TABLE relay.second (id int); SELECT 1 / 0;',
    );
    const before = await count('schema_migrations');
    await assert.rejects(
      migrate(database.config('migrator'), logger, directory),
      /division by zero/,
    );
    const left = await database.admin(
      "SELECT 1 FROM pg_tables WHERE schemaname = 'relay' AND tablename IN ('first', 'second')",
    );
    assert.equal(left.rowCount, 0);
    assert.equal(await count('schema_migrations'), before);
  });
});

describe('database roles', () => {
  it('have no elevated attributes', async () => {
    const roles = await database.admin(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin
       FROM pg_roles WHERE rolname LIKE 'relay%' ORDER BY rolname`,
    );
    assert.equal(roles.rows.length, 5);
    for (const role of roles.rows) {
      assert.equal(role['rolsuper'], false);
      assert.equal(role['rolbypassrls'], false);
      assert.equal(role['rolcreaterole'], false);
      assert.equal(role['rolcreatedb'], false);
      assert.equal(role['rolcanlogin'], role['rolname'] !== 'relay_engine');
    }
  });

  for (const role of runtimeRoles) {
    it(`stop relay_${role} from changing the schema or its history`, async () => {
      await withPool(role, async (pool) => {
        for (const statement of [
          'CREATE TABLE relay.intruder (id int)',
          'CREATE TABLE public.intruder (id int)',
          'CREATE TEMP TABLE intruder (id int)',
          'CREATE SCHEMA intruder',
          'DROP TABLE relay.schema_migrations',
          'DELETE FROM relay.schema_migrations',
          'SET ROLE relay_engine',
          'SET ROLE relay_migrator',
        ]) {
          await assert.rejects(pool.query(statement), { code: /^(42501|42P01)$/ }, statement);
        }
      });
    });
  }

  it('do not receive execute rights on new functions automatically', async () => {
    const migrator = createPool(database.config('migrator'), 'relay-test', logger);
    try {
      await migrator.query("CREATE FUNCTION relay.probe() RETURNS int LANGUAGE sql AS 'SELECT 1'");
      await withPool('api', async (pool) => {
        await assert.rejects(pool.query('SELECT relay.probe()'), { code: '42501' });
      });
    } finally {
      await migrator.query('DROP FUNCTION IF EXISTS relay.probe()');
      await migrator.end();
    }
  });
});

describe('transactions', () => {
  before(async () => {
    await database.admin(
      `CREATE TABLE relay.items (id int PRIMARY KEY);
       GRANT SELECT, INSERT ON relay.items TO relay_api`,
    );
  });
  after(async () => {
    await database.admin('DROP TABLE relay.items');
  });

  it('commit all changes and return the result', async () => {
    await withPool('api', async (pool) => {
      const result = await withTransaction(pool, async (client) => {
        await client.query('INSERT INTO relay.items VALUES ($1), ($2)', [1, 2]);
        return 'saved';
      });
      assert.equal(result, 'saved');
      assert.equal(await count('items'), 2);
    });
  });

  it('roll back everything after an application error, and keep the connection usable', async () => {
    await withPool('api', async (pool) => {
      const failure = new Error('stop here');
      await assert.rejects(
        withTransaction(pool, async (client) => {
          await client.query('INSERT INTO relay.items VALUES (10)');
          throw failure;
        }),
        failure,
      );
      assert.equal(await count('items'), 2);
      assert.equal((await pool.query('SELECT 1')).rowCount, 1);
    });
  });

  it('roll back everything after a database error', async () => {
    await withPool('api', async (pool) => {
      await assert.rejects(
        withTransaction(pool, async (client) => {
          await client.query('INSERT INTO relay.items VALUES (20)');
          await client.query('INSERT INTO relay.items VALUES (1)');
        }),
        { code: '23505' },
      );
      assert.equal(await count('items'), 2);
    });
  });

  it('never report success when a swallowed error aborted the transaction', async () => {
    await withPool('api', async (pool) => {
      await assert.rejects(
        withTransaction(pool, async (client) => {
          await client.query('INSERT INTO relay.items VALUES (30)');
          await client.query('INSERT INTO relay.items VALUES (1)').catch(() => undefined);
        }),
        TransactionAbortedError,
      );
      assert.equal(await count('items'), 2);
    });
  });

  it('survive losing the connection, and replace it', async () => {
    await withPool('api', async (pool) => {
      await assert.rejects(
        withTransaction(pool, async (client) => {
          await client.query('INSERT INTO relay.items VALUES (40)');
          const backend = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
          await database.admin('SELECT pg_terminate_backend($1)', [backend.rows[0]?.pid]);
          await client.query('SELECT 1');
        }),
      );
      assert.equal(await count('items'), 2);
      assert.equal((await pool.query('SELECT 1')).rowCount, 1);
    });
  });

  it('are stopped by the statement and lock timeouts', async () => {
    const settings = { poolMax: 2, statementTimeoutMs: 300, lockTimeoutMs: 100 };
    const pool = createPool(database.config('api', settings), 'relay-test', logger);
    try {
      await assert.rejects(pool.query('SELECT pg_sleep(5)'), { code: '57014' });
      await assert.rejects(
        withTransaction(pool, async (first) => {
          await first.query('SELECT pg_advisory_xact_lock(1)');
          await withTransaction(pool, async (second) => {
            await second.query('SELECT pg_advisory_xact_lock(1)');
          });
        }),
        { code: '55P03' },
      );
    } finally {
      await pool.end();
    }
  });
});
