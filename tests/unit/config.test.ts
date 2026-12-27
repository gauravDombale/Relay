import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { ConfigError, loadMigrateConfig, loadServiceConfig, Secret, type Env } from '@relay/config';

const canary = 'canary-5f1d9c';
const valid: Env = {
  NODE_ENV: 'test',
  DB_HOST: 'localhost',
  DB_TLS: 'disable',
  DB_PASSWORD: canary,
};

function problems(env: Env): readonly string[] {
  try {
    loadServiceConfig('api', env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
}

test('a valid environment loads with the documented defaults', () => {
  const config = loadServiceConfig('worker', valid);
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
  assert.deepEqual(problems({ ...valid, NODE_ENV: 'production' }), [
    'DB_TLS must be verify-full in production',
  ]);
  assert.deepEqual(problems({ ...valid, NODE_ENV: 'production', DB_TLS: undefined }), []);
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
  assert.equal(loadServiceConfig('api', fromFile).database.password.reveal(), canary);
  assert.equal(problems({ ...valid, DB_PASSWORD_FILE: file }).length, 1);
  writeFileSync(file, '\n');
  assert.deepEqual(problems(fromFile), ['DB_PASSWORD_FILE points to an empty file']);
  assert.deepEqual(problems({ ...fromFile, DB_PASSWORD_FILE: join(directory, 'missing') }), [
    'DB_PASSWORD_FILE cannot be read',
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
