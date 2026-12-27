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
  stop(): Promise<void>;
}

/** Starts a disposable PostgreSQL with the same roles and privileges as Compose. */
export async function startDatabase(): Promise<TestDatabase> {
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
      { source: rolesScript, target: '/docker-entrypoint-initdb.d/10-roles.sh', mode: 0o755 },
    ])
    // Durability settings stay at their defaults, because crash tests rely on them.
    .withCommand(['postgres', '-c', 'shared_buffers=64MB'])
    .withResourcesQuota({ memory: 0.5 })
    .withExposedPorts(5432)
    // The image restarts PostgreSQL once after running the setup script.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .withStartupTimeout(60_000)
    .start();
  const host = container.getHost();
  const port = container.getMappedPort(5432);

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
      const client = new pg.Client({
        host,
        port,
        database: 'relay',
        user: 'postgres',
        password: superuserPassword,
      });
      await client.connect();
      try {
        return await client.query<Record<string, unknown>>(text, values);
      } finally {
        await client.end();
      }
    },
    stop: async () => {
      await container.stop();
    },
  };
}
