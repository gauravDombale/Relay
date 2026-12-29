import { fileURLToPath } from 'node:url';
import { runner } from 'node-pg-migrate';
import type { DatabaseConfig } from '@relay/config';
import type { Logger } from '@relay/telemetry';
import { connectionOptions, type Pool } from './pool.ts';

const migrationsDirectory = fileURLToPath(new URL('../migrations', import.meta.url));

/** The newest migration this version of the code relies on. */
export const requiredMigration = '0018_run_search_and_workers';

/**
 * Applies pending migrations in one transaction. Concurrent callers wait for each other,
 * and the second finds nothing left to do.
 */
export async function migrate(
  config: DatabaseConfig,
  logger: Logger,
  directory = migrationsDirectory,
): Promise<readonly string[]> {
  const log = (message: string): void => {
    logger.debug({ migration: message }, 'migration output');
  };
  const applied = await runner({
    databaseUrl: connectionOptions(config, 'relay-migrate'),
    dir: directory,
    direction: 'up',
    migrationsSchema: 'relay',
    createMigrationsSchema: true,
    migrationsTable: 'schema_migrations',
    checkOrder: true,
    singleTransaction: true,
    advisoryLockMode: 'wait',
    logger: { debug: log, info: log, warn: log, error: log },
  });
  return applied.map((migration) => migration.name);
}

/** True when the database answers and has the migration this code needs. */
export async function isDatabaseReady(pool: Pool): Promise<boolean> {
  const result = await pool.query<{ ready: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM relay.schema_migrations WHERE name = $1) AS ready',
    [requiredMigration],
  );
  return result.rows[0]?.ready === true;
}
