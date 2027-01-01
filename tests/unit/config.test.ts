import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import {
  ConfigError,
  loadApiConfig,
  loadMigrateConfig,
  loadSchedulerConfig,
  loadWorkerConfig,
  Secret,
  type Env,
} from '@relay/config';

const canary = 'canary-5f1d9c';
const valid: Env = {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_TLS: 'disable',
  DB_PASSWORD: canary,
};

function problems(env: Env, load: (source: Env) => unknown = loadWorkerConfig) {
  try {
    load(env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
}

test('a valid environment loads with the documented defaults', () => {
  const config = loadWorkerConfig(valid);
  assert.equal(config.database.user, 'relay_worker');
  assert.equal(config.database.poolMax, 5);
  assert.equal(config.database.lockTimeoutMs, 500);
  assert.equal(config.database.password.reveal(), canary);
  assert.equal(loadMigrateConfig(valid).database.user, 'relay_migrator');
});

test('every missing setting is reported at once', () => {
  assert.deepEqual(problems({}), [
    'NODE_ENV is required',
    'DB_HOST is required',
    'DB_PASSWORD or DB_PASSWORD_FILE is required',
  ]);
});

test('production refuses an unencrypted database connection', () => {
  const released = { ...valid, NODE_ENV: 'production', RELAY_VERSION: 'a1b2c3d4e5f6' };
  assert.deepEqual(problems(released), ['DB_TLS must be verify-full in production']);
  assert.deepEqual(problems({ ...released, DB_TLS: undefined }), []);
});

test('production runs only an image that knows its release', () => {
  assert.equal(loadWorkerConfig(valid).version, 'development');
  assert.equal(
    loadWorkerConfig({ ...valid, RELAY_VERSION: 'a1b2c3d4e5f6' }).version,
    'a1b2c3d4e5f6',
  );
  const production = { ...valid, NODE_ENV: 'production', DB_TLS: undefined };
  for (const RELAY_VERSION of [undefined, 'development']) {
    assert.deepEqual(problems({ ...production, RELAY_VERSION }), [
      'RELAY_VERSION must name a release in production',
    ]);
  }
  for (const RELAY_VERSION of ['a b', 'x'.repeat(65), 'a"b', '${HOME}']) {
    assert.match(problems({ ...production, RELAY_VERSION }).join(), /1 to 64 letters, digits/);
  }
});

test('invalid values are named but never repeated in the error', () => {
  for (const name of ['NODE_ENV', 'LOG_LEVEL', 'HTTP_PORT', 'DB_PORT', 'DB_POOL_MAX']) {
    const found = problems({ ...valid, [name]: canary });
    assert.equal(found.length, 1);
    assert.match(found[0] ?? '', new RegExp(`^${name} must be`));
    assert.ok(!found.join().includes(canary));
  }
});

test('integers reject signs, decimals, exponents and values out of range', () => {
  for (const value of ['-1', '1.5', '1e3', '0x10', '65536', '99999999999999999999']) {
    assert.equal(problems({ ...valid, HTTP_PORT: value }).length, 1, value);
  }
});

test('a secret can come from a mounted file, but not from two places', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'relay-config-'));
  t.after(() => {
    rmSync(directory, { recursive: true });
  });
  const file = join(directory, 'password');
  writeFileSync(file, `${canary}\n`);
  const fromFile = { ...valid, DB_PASSWORD: undefined, DB_PASSWORD_FILE: file };
  assert.equal(loadWorkerConfig(fromFile).database.password.reveal(), canary);
  assert.equal(problems({ ...valid, DB_PASSWORD_FILE: file }).length, 1);
  writeFileSync(file, '\n');
  assert.deepEqual(problems(fromFile), ['DB_PASSWORD_FILE points to an empty file']);
  assert.deepEqual(problems({ ...fromFile, DB_PASSWORD_FILE: join(directory, 'missing') }), [
    'DB_PASSWORD_FILE cannot be read',
  ]);
});

test('worker settings have safe defaults, and leave room for a missed heartbeat', () => {
  assert.partialDeepStrictEqual(loadWorkerConfig(valid), {
    concurrency: 10,
    leaseMs: 30_000,
    heartbeatMs: 10_000,
    drainMs: 8_000,
  });
  const timing = { WORKER_LEASE_MS: '1000', WORKER_HEARTBEAT_MS: '501' };
  assert.deepEqual(problems({ ...valid, ...timing }, loadWorkerConfig), [
    'WORKER_HEARTBEAT_MS must be at most half of WORKER_LEASE_MS',
  ]);
  assert.deepEqual(
    problems({ ...valid, ...timing, WORKER_HEARTBEAT_MS: '500' }, loadWorkerConfig),
    [],
  );
});

test('the scheduler looks often enough to recover a lost worker within 10 seconds', () => {
  assert.partialDeepStrictEqual(loadSchedulerConfig(valid), {
    sweepMs: 2_000,
    reconcileMs: 60_000,
  });
});

test('history is kept for 30 days and the audit log for a year, unless told otherwise', () => {
  assert.deepEqual(loadSchedulerConfig(valid).retention, { runDays: 30, auditDays: 365 });
  const set = { RETENTION_RUN_DAYS: '7', RETENTION_AUDIT_DAYS: '90' };
  const { retention } = loadSchedulerConfig({ ...valid, ...set });
  assert.deepEqual(retention, { runDays: 7, auditDays: 90 });
  // A typing mistake must not remove everything.
  for (const wrong of [
    { RETENTION_RUN_DAYS: '0' },
    { RETENTION_RUN_DAYS: '-1' },
    { RETENTION_AUDIT_DAYS: '29' },
  ]) {
    assert.equal(problems({ ...valid, ...wrong }, loadSchedulerConfig).length, 1);
  }
});

test('metrics of the API never share the port that is open to users', () => {
  const api = { ...valid, PUBLIC_ORIGIN: 'http://localhost:3000', HTTP_PORT: '3000' };
  assert.equal(loadApiConfig(api).metricsPort, undefined);
  assert.equal(loadApiConfig({ ...api, METRICS_PORT: '9464' }).metricsPort, 9464);
  assert.deepEqual(problems({ ...api, METRICS_PORT: '3000' }, loadApiConfig), [
    'METRICS_PORT must differ from HTTP_PORT, which is open to users',
  ]);
});

test('a secret cannot be printed or serialized by accident', () => {
  const secret = new Secret(canary);
  for (const text of [
    String(secret),
    JSON.stringify({ secret }),
    inspect({ secret }, { depth: 5, showHidden: true }),
  ]) {
    assert.ok(!text.includes(canary));
    assert.ok(text.includes('[REDACTED]'));
  }
});

test('the API refuses unsafe sign-in settings in production', () => {
  const api = { ...valid, PUBLIC_ORIGIN: 'http://localhost:3000', DEV_LOGIN: 'enabled' };
  assert.equal(loadApiConfig(api).devLogin, true);
  assert.equal(loadApiConfig({ ...api, DEV_LOGIN: undefined }).devLogin, false);

  const production = {
    ...valid,
    NODE_ENV: 'production',
    RELAY_VERSION: 'a1b2c3d4e5f6',
    DB_TLS: undefined,
    PUBLIC_ORIGIN: 'https://relay.test',
    OIDC_ISSUER: 'https://issuer.test',
    OIDC_CLIENT_ID: 'relay',
    OIDC_CLIENT_SECRET: canary,
  };
  assert.deepEqual(problems(production, loadApiConfig), []);
  const refused: [Env, string][] = [
    [{ DEV_LOGIN: 'enabled' }, 'DEV_LOGIN cannot be enabled in production'],
    [{ PUBLIC_ORIGIN: 'http://relay.test' }, 'PUBLIC_ORIGIN must use https in production'],
    [{ OIDC_ISSUER: 'http://issuer.test' }, 'OIDC_ISSUER must use https in production'],
    [{ OIDC_ISSUER: undefined }, 'OIDC_ISSUER is required'],
  ];
  for (const [change, problem] of refused) {
    assert.deepEqual(problems({ ...production, ...change }, loadApiConfig), [problem]);
  }
  for (const origin of ['relay.test', 'http://relay.test/', 'http://a:b@relay.test', 'ftp://x']) {
    assert.ok(problems({ ...api, PUBLIC_ORIGIN: origin }, loadApiConfig).length > 0, origin);
  }
});

test('the API trusts no proxy and limits each address unless told otherwise', () => {
  const api = { ...valid, PUBLIC_ORIGIN: 'http://localhost:3000' };
  assert.deepEqual(loadApiConfig(api).ingress, {
    requestsPerMinute: 6_000,
    signInsPerMinute: 60,
    trustedProxies: [],
  });
  const set = { REQUESTS_PER_MINUTE: '50', SIGN_INS_PER_MINUTE: '5' };
  const TRUSTED_PROXIES = '10.0.0.2, 172.31.250.0/29,fd00::/64';
  assert.deepEqual(loadApiConfig({ ...api, ...set, TRUSTED_PROXIES }).ingress, {
    requestsPerMinute: 50,
    signInsPerMinute: 5,
    trustedProxies: ['10.0.0.2', '172.31.250.0/29', 'fd00::/64'],
  });
  // A limit cannot be switched off, and nobody can trust the whole internet by accident.
  for (const name of ['REQUESTS_PER_MINUTE', 'SIGN_INS_PER_MINUTE']) {
    assert.equal(problems({ ...api, [name]: '0' }, loadApiConfig).length, 1);
  }
  const wrong = ['true', '*', 'web', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/8/8', '10.1', '::/129'];
  for (const value of [...wrong, '0.0.0.0/0', '::/0', '10.0.0.0/7', 'fd00::/15', '10.0.0.2,,']) {
    assert.deepEqual(
      problems({ ...api, TRUSTED_PROXIES: value }, loadApiConfig),
      ['TRUSTED_PROXIES must list IP addresses or ranges such as 10.0.0.0/8, separated by commas'],
      value,
    );
  }
});

test('traces go nowhere until a collector is named, by an address that can be right', () => {
  assert.deepEqual(loadWorkerConfig(valid).traces, {
    endpoint: undefined,
    samplePercent: 100,
    limits: { stopMs: 1_000 },
  });
  const endpoint = 'http://collector:4318/v1/traces';
  assert.partialDeepStrictEqual(
    loadWorkerConfig({
      ...valid,
      TRACES_ENDPOINT: endpoint,
      TRACE_SAMPLE_PERCENT: '5',
      SHUTDOWN_TIMEOUT_MS: '2000',
    }).traces,
    { endpoint, samplePercent: 5, limits: { stopMs: 200 } },
  );
  const wrong = { 'http://collector:4318': /include the path/, 'ftp://x/v1': /http or https/ };
  for (const [value, message] of Object.entries(wrong)) {
    assert.match(problems({ ...valid, TRACES_ENDPOINT: value }).join(), message);
  }
  assert.match(
    problems({ ...valid, TRACES_ENDPOINT: 'http://user:secret@collector/v1/traces' }).join(),
    /without credentials/,
  );
  assert.match(problems({ ...valid, TRACE_SAMPLE_PERCENT: '101' }).join(), /0 to 100/);
  assert.match(
    problems({ ...valid, NODE_ENV: 'production', TRACES_ENDPOINT: endpoint }).join(),
    /TRACES_ENDPOINT must use https in production/,
  );
});
