import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { Secret, type DatabaseConfig } from '@relay/config';

const image =
  'postgres:18.7-trixie@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc';
const rolesScript = fileURLToPath(
  new URL('../../../infra/docker/postgres/10-roles.sh', import.meta.url),
);

export type DatabaseRole = 'migrator' | 'api' | 'scheduler' | 'worker';

export interface TestDatabase {
  readonly container: StartedTestContainer;
  /** Connection settings for one of the real runtime roles. */
  config(role: DatabaseRole, overrides?: Partial<DatabaseConfig>): DatabaseConfig;
  /** Runs one statement as the superuser. For test setup and inspection only. */
  admin(text: string, values?: unknown[]): Promise<pg.QueryResult<Record<string, unknown>>>;
  /** A superuser's connection that stays open, for asking often. The caller ends it. */
  observer(): Promise<pg.Client>;
  stop(): Promise<void>;
}

export interface TestDatabaseOptions {
  readonly managed?: boolean;
  readonly settings?: readonly string[];
  readonly memoryMb?: number;
}

/** What a provider of managed databases gives its customers: no superuser. */
const managedScript = `#!/bin/bash
set -euo pipefail
psql -v ON_ERROR_STOP=1 -U postgres -c 'CREATE ROLE provider_admin LOGIN CREATEDB CREATEROLE'
POSTGRES_USER=provider_admin bash /10-roles.sh
`;

/**
 * Starts a disposable PostgreSQL with the same roles and privileges as Compose. With `managed`, they
 * are created by `provider_admin`, who is not a superuser. `settings` are given to the server.
 */
export async function startDatabase({
  managed = false,
  settings = [],
  memoryMb = 512,
}: TestDatabaseOptions = {}): Promise<TestDatabase> {
  const newPassword = (): string => randomBytes(24).toString('hex');
  const superuserPassword = newPassword();
  const passwords: Record<DatabaseRole, string> = {
    migrator: newPassword(),
    api: newPassword(),
    scheduler: newPassword(),
    worker: newPassword(),
  };
  const container = await new GenericContainer(image)
    .withEnvironment({ POSTGRES_PASSWORD: superuserPassword })
    .withCopyContentToContainer(
      Object.entries(passwords).map(([role, content]) => ({
        content,
        target: `/run/secrets/relay_${role}_password`,
      })),
    )
    .withCopyFilesToContainer([
      {
        source: rolesScript,
        target: managed ? '/10-roles.sh' : '/docker-entrypoint-initdb.d/10-roles.sh',
        mode: 0o755,
      },
    ])
    .withCopyContentToContainer(
      managed
        ? [
            {
              content: managedScript,
              target: '/docker-entrypoint-initdb.d/managed.sh',
              mode: 0o755,
            },
          ]
        : [],
    )
    // Durability settings stay at their defaults, because crash tests rely on them.
    .withCommand([
      'postgres',
      ...['shared_buffers=64MB', ...settings].flatMap((setting) => ['-c', setting]),
    ])
    .withResourcesQuota({ memory: memoryMb / 1_024 })
    .withExposedPorts(5432)
    // The image restarts PostgreSQL once after running the setup script.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(60_000)
    .start();
  const host = container.getHost();
  const port = container.getMappedPort(5432);
  const observer = async () => {
    const client = new pg.Client({
      host,
      port,
      database: 'relay',
      user: 'postgres',
      password: superuserPassword,
    });
    await client.connect();
    return client;
  };

  return {
    container,
    config: (role, overrides = {}) => ({
      host,
      port,
      name: 'relay',
      user: `relay_${role}`,
      password: new Secret(passwords[role]),
      tls: undefined,
      poolMax: 5,
      connectTimeoutMs: 3_000,
      statementTimeoutMs: 5_000,
      lockTimeoutMs: 500,
      idleInTransactionTimeoutMs: 5_000,
      ...overrides,
    }),
    admin: async (text, values) => {
      const client = await observer();
      try {
        return await client.query<Record<string, unknown>>(text, values);
      } finally {
        await client.end();
      }
    },
    observer,
    stop: async () => {
      await container.stop();
    },
  };
}
