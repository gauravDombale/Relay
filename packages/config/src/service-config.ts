import { isIP } from 'node:net';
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
  /** The release that the image was built for, or `development`. */
  readonly version: string;
  readonly environment: Environment;
  readonly logLevel: LogLevel;
  readonly database: DatabaseConfig;
}

export interface TracesConfig {
  /** The collector's full address for traces. Without it, no trace leaves the process. */
  readonly endpoint: string | undefined;
  readonly samplePercent: number;
  readonly limits: { readonly stopMs: number };
}

export interface ServiceConfig extends BaseConfig {
  readonly traces: TracesConfig;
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

const unreleased = 'development';

function readVersion(env: EnvReader, environment: Environment): string {
  const version = env.string('RELAY_VERSION', unreleased);
  if (!/^[\w.-]{1,64}$/.test(version)) {
    env.problem('RELAY_VERSION must have 1 to 64 letters, digits, dots, dashes or underscores');
  }
  // The image sets it. Without it, nobody could say what is running.
  if (environment === 'production' && version === unreleased) {
    env.problem('RELAY_VERSION must name a release in production');
  }
  return version;
}

function readBase(env: EnvReader, service: ServiceName): BaseConfig {
  // Deliberately has no default: an unset environment must not become a permissive one.
  const environment = env.oneOf('NODE_ENV', ['development', 'test', 'production']);
  return {
    service,
    version: readVersion(env, environment),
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

function readTraces(
  env: EnvReader,
  environment: Environment,
  shutdownTimeoutMs: number,
): TracesConfig {
  const endpoint = env.has('TRACES_ENDPOINT')
    ? readUrl(env, 'TRACES_ENDPOINT', environment)
    : undefined;
  if (endpoint !== undefined && URL.parse(endpoint)?.pathname === '/') {
    env.problem('TRACES_ENDPOINT must include the path, which is usually /v1/traces');
  }
  return {
    endpoint,
    samplePercent: env.integer('TRACE_SAMPLE_PERCENT', { fallback: 100, min: 0, max: 100 }),
    // A worker uses most of its shutdown for running tasks, and must keep to the rest.
    limits: { stopMs: Math.min(1_000, Math.floor(shutdownTimeoutMs / 10)) },
  };
}

function readService(env: EnvReader, service: Exclude<ServiceName, 'migrate'>): ServiceConfig {
  const base = readBase(env, service);
  const shutdownTimeoutMs = env.integer('SHUTDOWN_TIMEOUT_MS', {
    fallback: 10_000,
    min: 100,
    max: 300_000,
  });
  return {
    ...base,
    http: {
      host: env.string('HTTP_HOST', '127.0.0.1'),
      port: env.integer('HTTP_PORT', { fallback: 3000, min: 0, max: 65_535 }),
    },
    shutdownTimeoutMs,
    traces: readTraces(env, base.environment, shutdownTimeoutMs),
  };
}

export interface WorkerConfig extends ServiceConfig {
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  readonly pollMs: { readonly min: number; readonly max: number };
  /** Shorter than the shutdown limit, so that abandoned tasks can still be logged. */
  readonly drainMs: number;
}

export function loadWorkerConfig(source: Env): WorkerConfig {
  const env = new EnvReader(source);
  const base = readService(env, 'worker');
  const leaseMs = env.integer('WORKER_LEASE_MS', { fallback: 30_000, min: 500, max: 300_000 });
  const heartbeatMs = env.integer('WORKER_HEARTBEAT_MS', {
    fallback: 10_000,
    min: 100,
    max: 100_000,
  });
  if (heartbeatMs * 2 > leaseMs) {
    env.problem('WORKER_HEARTBEAT_MS must be at most half of WORKER_LEASE_MS');
  }
  const config: WorkerConfig = {
    ...base,
    concurrency: env.integer('WORKER_CONCURRENCY', { fallback: 10, min: 1, max: 100 }),
    leaseMs,
    heartbeatMs,
    pollMs: { min: 250, max: 2_000 },
    drainMs: Math.floor(base.shutdownTimeoutMs * 0.8),
  };
  env.finish();
  return config;
}

export interface SchedulerConfig extends ServiceConfig {
  readonly sweepMs: number;
  readonly reconcileMs: number;
  /** Pause between two looks for old data. */
  readonly retentionMs: number;
  readonly retention: { readonly runDays: number; readonly auditDays: number };
}

export function loadSchedulerConfig(source: Env): SchedulerConfig {
  const env = new EnvReader(source);
  const config: SchedulerConfig = {
    ...readService(env, 'scheduler'),
    sweepMs: env.integer('SCHEDULER_SWEEP_MS', { fallback: 2_000, min: 50, max: 60_000 }),
    reconcileMs: env.integer('SCHEDULER_RECONCILE_MS', {
      fallback: 60_000,
      min: 100,
      max: 3_600_000,
    }),
    retentionMs: env.integer('SCHEDULER_RETENTION_MS', {
      fallback: 60_000,
      min: 100,
      max: 86_400_000,
    }),
    retention: {
      runDays: env.integer('RETENTION_RUN_DAYS', { fallback: 30, min: 1, max: 3_650 }),
      auditDays: env.integer('RETENTION_AUDIT_DAYS', { fallback: 365, min: 30, max: 3_650 }),
    },
  };
  env.finish();
  return config;
}

export interface OidcConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: Secret;
}

/** Limits for everyone who can reach the API, before it knows who they are. */
export interface IngressConfig {
  readonly requestsPerMinute: number;
  readonly signInsPerMinute: number;
  /** The only senders whose `x-forwarded-for` is believed. */
  readonly trustedProxies: readonly string[];
}

export interface ApiConfig extends ServiceConfig {
  readonly ingress: IngressConfig;
  /** The one origin that browsers use, for example `https://relay.example.com`. */
  readonly publicOrigin: string;
  readonly oidc: OidcConfig | undefined;
  readonly devLogin: boolean;
  /** Private port for metrics. Without it, the API offers none. */
  readonly metricsPort: number | undefined;
}

/** Accepts an origin or issuer URL. Plain HTTP is allowed only outside production. */
function readUrl(env: EnvReader, name: string, environment: Environment): string {
  const value = env.string(name);
  if (value === '') return value;
  const url = URL.parse(value);
  if (url === null || !['http:', 'https:'].includes(url.protocol) || url.username !== '') {
    env.problem(`${name} must be an http or https URL without credentials`);
  } else if (environment === 'production' && url.protocol !== 'https:') {
    env.problem(`${name} must use https in production`);
  }
  return value;
}

/** An address, or a range that is small enough to be somebody's own network. */
function isAddressOrRange(value: string): boolean {
  const [address = '', prefix, ...rest] = value.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  const [min, max] = version === 4 ? [8, 32] : [16, 128];
  return /^\d{1,3}$/.test(prefix) && Number(prefix) >= min && Number(prefix) <= max;
}

function readIngress(env: EnvReader): IngressConfig {
  const trustedProxies = env.has('TRUSTED_PROXIES')
    ? env
        .string('TRUSTED_PROXIES')
        .split(',')
        .map((entry) => entry.trim())
    : [];
  if (!trustedProxies.every(isAddressOrRange)) {
    env.problem(
      'TRUSTED_PROXIES must list IP addresses or ranges such as 10.0.0.0/8, separated by commas',
    );
  }
  const limit = { min: 1, max: 1_000_000 };
  return {
    requestsPerMinute: env.integer('REQUESTS_PER_MINUTE', { fallback: 6_000, ...limit }),
    signInsPerMinute: env.integer('SIGN_INS_PER_MINUTE', { fallback: 60, ...limit }),
    trustedProxies,
  };
}

export function loadApiConfig(source: Env): ApiConfig {
  const env = new EnvReader(source);
  const base = readService(env, 'api');
  const publicOrigin = readUrl(env, 'PUBLIC_ORIGIN', base.environment);
  if (publicOrigin !== '' && URL.parse(publicOrigin)?.origin !== publicOrigin) {
    env.problem('PUBLIC_ORIGIN must be an origin, without a path or trailing slash');
  }
  const devLogin = env.oneOf('DEV_LOGIN', ['disabled', 'enabled'], 'disabled') === 'enabled';
  if (devLogin && base.environment === 'production') {
    env.problem('DEV_LOGIN cannot be enabled in production');
  }
  const wantsOidc = env.has('OIDC_ISSUER') || base.environment === 'production';
  const oidc = wantsOidc
    ? {
        issuer: readUrl(env, 'OIDC_ISSUER', base.environment),
        clientId: env.string('OIDC_CLIENT_ID'),
        clientSecret: env.secret('OIDC_CLIENT_SECRET'),
      }
    : undefined;
  const metricsPort = env.has('METRICS_PORT')
    ? env.integer('METRICS_PORT', { fallback: 0, min: 1, max: 65_535 })
    : undefined;
  if (metricsPort === base.http.port) {
    env.problem('METRICS_PORT must differ from HTTP_PORT, which is open to users');
  }
  const ingress = readIngress(env);
  env.finish();
  return { ...base, publicOrigin, oidc, devLogin, metricsPort, ingress };
}
