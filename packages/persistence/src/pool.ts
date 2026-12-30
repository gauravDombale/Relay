import pg from 'pg';
import type { DatabaseConfig } from '@relay/config';
import type { Logger, Metrics } from '@relay/telemetry';

export type Pool = pg.Pool;

export function connectionOptions(
  config: DatabaseConfig,
  applicationName: string,
): pg.ClientConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.name,
    user: config.user,
    password: config.password.reveal(),
    ssl:
      config.tls === undefined
        ? false
        : {
            rejectUnauthorized: true,
            ...(config.tls.ca === undefined ? {} : { ca: config.tls.ca }),
          },
    application_name: applicationName,
    connectionTimeoutMillis: config.connectTimeoutMs,
    keepAlive: true,
  };
}

/** Creates a bounded pool. Waiting for a connection also counts towards `connectTimeoutMs`. */
export function createPool(config: DatabaseConfig, applicationName: string, logger: Logger): Pool {
  const pool = new pg.Pool({
    ...connectionOptions(config, applicationName),
    max: config.poolMax,
    idleTimeoutMillis: 30_000,
    statement_timeout: config.statementTimeoutMs,
    lock_timeout: config.lockTimeoutMs,
    idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs,
    // Covers a server that stops responding, which statement_timeout cannot.
    query_timeout: config.statementTimeoutMs + 2_000,
  });
  // Without a listener, losing an idle connection would crash the process.
  pool.on('error', (error) => {
    logger.warn({ err: error }, 'idle database connection lost');
  });
  return pool;
}

/** A growing number of waiting requests means that the pool or the database is too slow. */
export function observePool(pool: Pool, metrics: Metrics): void {
  metrics.gauge('relay_database_connections', 'Open connections', () => pool.totalCount);
  metrics.gauge(
    'relay_database_connections_max',
    'Connections that may be open',
    () => pool.options.max,
  );
  metrics.gauge('relay_database_connections_idle', 'Unused connections', () => pool.idleCount);
  metrics.gauge(
    'relay_database_requests_waiting',
    'Requests that wait for a connection',
    () => pool.waitingCount,
  );
}
