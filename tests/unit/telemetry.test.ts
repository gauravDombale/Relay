import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Secret } from '@relay/config';
import {
  createLogger,
  createReadiness,
  Metrics,
  redactText,
  startHealthServer,
} from '@relay/telemetry';

const canary = 'canary-77ab31';

function capture() {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'test',
    level: 'debug',
    destination: { write: (line: string) => void lines.push(line) },
  });
  return { logger, lines };
}

test('a secret never reaches the log, wherever it is placed', () => {
  const { logger, lines } = capture();
  const url = `postgres://user:${canary}@db:5432/relay`;
  const databaseError = Object.assign(new Error(`cannot connect to ${url}`), {
    code: '28P01',
    detail: `Key (token)=(${canary}) already exists.`,
  });
  logger.info({ password: canary }, 'field');
  logger.info({ a: { b: [{ apiKey: canary, 'x-api-key': canary }] } }, 'nested');
  logger.info(
    { headers: { Authorization: `Bearer ${canary}`, cookie: `sid=${canary}` } },
    'headers',
  );
  logger.info(`connecting to ${url}`);
  logger.info({ note: `Bearer ${canary}` }, 'scheme in text');
  logger.info({ config: { value: new Secret(canary) } }, 'wrapped');
  logger.error({ err: databaseError }, 'error field');
  logger.error(databaseError);
  logger.error({ err: new Error('outer', { cause: databaseError }) }, 'cause');
  logger.child({ sessionToken: canary }).info('child binding');
  logger
    .child({ a: 1 })
    .child({ nested: { password: canary } })
    .info('grandchild binding');
  assert.equal(lines.length, 11);
  for (const line of lines) {
    assert.ok(!line.includes(canary), line);
    assert.doesNotThrow(() => void JSON.parse(line));
  }
});

test('useful fields survive redaction', () => {
  const { logger, lines } = capture();
  logger.child({ requestId: 'req-1' }).error({ err: new TypeError('boom'), count: 3 }, 'failed');
  const entry = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
  assert.equal(entry['level'], 'error');
  assert.equal(entry['service'], 'test');
  assert.equal(entry['requestId'], 'req-1');
  assert.equal(entry['count'], 3);
  assert.equal((entry['err'] as { type: string }).type, 'TypeError');
});

test('circular and very large values are bounded', () => {
  const { logger, lines } = capture();
  const circular: Record<string, unknown> = { text: 'x'.repeat(1_000_000) };
  circular['self'] = circular;
  logger.info({ circular, list: Array.from({ length: 10_000 }, (_, i) => i), big: 10n });
  assert.ok((lines[0]?.length ?? Infinity) < 50_000);
});

test('redaction stays fast on hostile text', () => {
  const started = performance.now();
  redactText('a'.repeat(500_000));
  redactText('a://'.repeat(100_000));
  redactText('Bearer '.repeat(50_000));
  assert.ok(performance.now() - started < 1_000);
});

test('readiness reports failures by name and turns off while draining', async () => {
  const { probe, drain } = createReadiness({
    good: () => Promise.resolve(true),
    bad: () => Promise.reject(new Error(canary)),
  });
  assert.deepEqual(await probe(), { ready: false, checks: { good: 'ok', bad: 'failed' } });
  const healthy = createReadiness({ good: () => Promise.resolve(true) });
  assert.equal((await healthy.probe()).ready, true);
  healthy.drain();
  assert.equal((await healthy.probe()).ready, false);
  drain();
});

test('liveness does not depend on readiness', async (t) => {
  const server = await startHealthServer({
    host: '127.0.0.1',
    port: 0,
    probe: () => Promise.resolve({ ready: false, checks: { database: 'failed' } }),
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  const ready = await fetch(`${base}/health/ready`);
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { status: 'unavailable', checks: { database: 'failed' } });
  assert.equal((await fetch(`${base}/other`)).status, 404);
  assert.equal((await fetch(`${base}/health/live`, { method: 'POST' })).status, 405);
});

test('metrics are offered on the private server, and only if there are any', async (t) => {
  const metrics = new Metrics();
  const count = metrics.counter('test_events_total', 'Events', ['kind']);
  const observe = metrics.duration('test_seconds', 'Durations');
  let size = 1;
  metrics.gauge('test_size', 'Size', () => size);
  const options = {
    host: '127.0.0.1',
    port: 0,
    probe: () => Promise.resolve({ ready: true, checks: {} }),
  };
  const server = await startHealthServer({ ...options, metrics });
  const without = await startHealthServer(options);
  t.after(() => Promise.all([server.close(), without.close()]));
  count({ kind: 'a' });
  count({ kind: 'a' }, 2);
  observe(0.03);
  size = 7; // Read when asked, not when registered.
  const answer = await fetch(`http://127.0.0.1:${server.port}/metrics`);
  assert.match(answer.headers.get('content-type') ?? '', /^text\/plain/);
  const text = await answer.text();
  assert.match(text, /^test_events_total\{kind="a"\} 3$/m);
  assert.match(text, /^test_seconds_bucket\{le="0.05"\} 1$/m);
  assert.match(text, /^test_seconds_bucket\{le="0.025"\} 0$/m);
  assert.match(text, /^test_size 7$/m);
  assert.equal((await fetch(`http://127.0.0.1:${without.port}/metrics`)).status, 404);
});
