import { EnvReader, type Env } from './env-reader.ts';
import type { Secret } from './secret.ts';

export type Environment = 'development' | 'test' | 'production';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type ServiceName = 'api' | 'scheduler' | 'worker' | 'migrate';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly user: string;
  readonly password: Secret;
  readonly tls: { readonly ca: string | undefined } | undefined;
  readonly poolMax: number;
  readonly connectTimeoutMs: number;
  readonly statementTimeoutMs: number;
  readonly lockTimeoutMs: number;
  readonly idleInTransactionTimeoutMs: number;
}

export interface BaseConfig {
  readonly service: ServiceName;
  readonly environment: Environment;
  readonly logLevel: LogLevel;
  readonly database: DatabaseConfig;
}

export interface ServiceConfig extends BaseConfig {
  readonly http: { readonly host: string; readonly port: number };
  readonly shutdownTimeoutMs: number;
}

/** Pool sizes from the connection budget in docs/architecture.md. */
const defaultPoolMax: Record<ServiceName, number> = {
  api: 10,
  scheduler: 3,
  worker: 5,
  migrate: 1,
};

function readDatabase(
  env: EnvReader,
  service: ServiceName,
  environment: Environment,
): DatabaseConfig {
  const tlsMode = env.oneOf('DB_TLS', ['disable', 'verify-full'], 'verify-full');
  if (environment === 'production' && tlsMode !== 'verify-full') {
    env.problem('DB_TLS must be verify-full in production');
  }
  const ca = env.file('DB_TLS_CA_FILE');
  return {
    host: env.string('DB_HOST'),
    port: env.integer('DB_PORT', { fallback: 5432, min: 1, max: 65_535 }),
    name: env.string('DB_NAME', 'relay'),
    user: env.string('DB_USER', `relay_${service === 'migrate' ? 'migrator' : service}`),
    password: env.secret('DB_PASSWORD'),
    tls: tlsMode === 'verify-full' ? { ca } : undefined,
    poolMax: env.integer('DB_POOL_MAX', { fallback: defaultPoolMax[service], min: 1, max: 50 }),
    connectTimeoutMs: env.integer('DB_CONNECT_TIMEOUT_MS', {
      fallback: 3_000,
      min: 100,
      max: 60_000,
    }),
    statementTimeoutMs: env.integer('DB_STATEMENT_TIMEOUT_MS', {
      fallback: 5_000,
      min: 100,
      max: 600_000,
    }),
    lockTimeoutMs: env.integer('DB_LOCK_TIMEOUT_MS', { fallback: 500, min: 10, max: 60_000 }),
    idleInTransactionTimeoutMs: env.integer('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', {
      fallback: 5_000,
      min: 100,
      max: 60_000,
    }),
  };
}

function readBase(env: EnvReader, service: ServiceName): BaseConfig {
  // Deliberately has no default: an unset environment must not become a permissive one.
  const environment = env.oneOf('NODE_ENV', ['development', 'test', 'production']);
  return {
    service,
    environment,
    logLevel: env.oneOf('LOG_LEVEL', ['info', 'debug', 'warn', 'error'], 'info'),
    database: readDatabase(env, service, environment),
  };
}

export function loadMigrateConfig(source: Env): BaseConfig {
  const env = new EnvReader(source);
  const config = readBase(env, 'migrate');
  env.finish();
  return config;
}

export function loadServiceConfig(
  service: Exclude<ServiceName, 'migrate'>,
  source: Env,
): ServiceConfig {
  const env = new EnvReader(source);
  const config: ServiceConfig = {
    ...readBase(env, service),
    http: {
      host: env.string('HTTP_HOST', '127.0.0.1'),
      port: env.integer('HTTP_PORT', { fallback: 3000, min: 0, max: 65_535 }),
    },
    shutdownTimeoutMs: env.integer('SHUTDOWN_TIMEOUT_MS', {
      fallback: 10_000,
      min: 100,
      max: 300_000,
    }),
  };
  env.finish();
  return config;
}
