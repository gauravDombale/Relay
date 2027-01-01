import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLogger, Metrics, Tracing, type TracingOptions } from '@relay/telemetry';
import { TestCollector } from '../support/collector.ts';

const parent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const parentTrace = '0af7651916cd43dd8448eb211c80319c';
let collector: TestCollector;
let metrics: Metrics;
let logs: string[];

beforeEach(async () => {
  collector = await TestCollector.start();
  metrics = new Metrics();
  logs = [];
});
afterEach(() => collector.stop());

const create = (options: Partial<TracingOptions> = {}) =>
  new Tracing({
    service: 'test',
    endpoint: collector.url,
    metrics,
    logger: createLogger({
      service: 'test',
      level: 'info',
      destination: { write: (line: string) => void logs.push(line) },
    }),
    ...options,
    limits: { sendEveryMs: 10, sendTimeoutMs: 300, stopMs: 2_000, ...options.limits },
  });
const counted = async (result: string): Promise<number> => {
  const line = new RegExp(`^relay_trace_spans_total\\{result="${result}"\\} (\\d+)$`, 'm');
  return Number(line.exec(await metrics.render())?.[1] ?? 0);
};

test('a span continues the trace of its parent and arrives with its facts', async () => {
  const tracing = create({ version: 'a1b2c3d4e5f6' });
  const root = tracing.start('request', { kind: 'server' });
  assert.match(root.context, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const child = tracing.start('attempt', {
    parent: root.context,
    startedAt: Date.now() - 5_000,
    attributes: { 'relay.attempt': 2 },
  });
  assert.equal(child.traceId, root.traceId);
  child.set({ 'relay.result': 'FAILED', long: 'x'.repeat(1_000) });
  child.end({ failed: true });
  root.end();
  tracing.start('never ended');
  await tracing.stop();

  assert.deepEqual(collector.spans.map(({ name }) => name).sort(), ['attempt', 'request']);
  const sent = collector.spans.find(({ name }) => name === 'attempt') ?? assert.fail();
  assert.equal(sent.service, 'relay-test');
  assert.equal(sent.version, 'a1b2c3d4e5f6');
  assert.equal(sent.parentSpanId, root.context.split('-')[2]);
  assert.equal(sent.failed, true);
  assert.ok(sent.endedAt - sent.startedAt >= 5_000);
  assert.partialDeepStrictEqual(sent.attributes, { 'relay.attempt': 2, 'relay.result': 'FAILED' });
  assert.equal(String(sent.attributes['long']).length, 256);
  assert.equal(await counted('sent'), 2);
});

test('text that is not a valid context begins a new trace', async () => {
  const tracing = create();
  const zeros = `00-${'0'.repeat(32)}-b7ad6b7169203331-01`;
  const invalid = [
    undefined,
    null,
    '',
    'x',
    zeros,
    parent.toUpperCase(),
    `${parent}-x`,
    `${parent}\n`,
  ];
  for (const text of invalid) {
    const span = tracing.start('work', { parent: text });
    assert.match(span.traceId, /^(?!0{32})[0-9a-f]{32}$/);
    assert.notEqual(span.traceId, parentTrace, JSON.stringify(text));
  }
  assert.equal(tracing.start('work', { parent }).traceId, parentTrace);
  await tracing.stop();
});

test('the first span decides whether a trace is recorded, and the others follow', async () => {
  const none = create({ samplePercent: 0 });
  const root = none.start('unsampled');
  assert.match(root.context, /-00$/);
  assert.match(root.traceId, /^(?!0{32})[0-9a-f]{32}$/); // The logs still need it.
  root.end();
  none.start('sampled elsewhere', { parent }).end();
  await none.stop();

  const all = create({ metrics: new Metrics() });
  const child = all.start('child of unsampled', { parent: root.context });
  assert.equal(child.context.slice(0, 35), root.context.slice(0, 35));
  child.end();
  await all.stop();
  assert.deepEqual(
    collector.spans.map(({ name }) => name),
    ['sampled elsewhere'],
  );
});

test('without a collector configured, spans have IDs and nothing is sent', async () => {
  const tracing = create({ endpoint: undefined });
  const span = tracing.start('work');
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  span.end();
  await tracing.stop();
  assert.equal(collector.requests, 0);
});

test('a collector that is away is reported once, and holds nothing up', async () => {
  const { url } = collector;
  await collector.stop();
  const tracing = create({ endpoint: url });
  for (let round = 1; round <= 3; round += 1) {
    tracing.start('work').end();
    const deadline = performance.now() + 5_000;
    while ((await counted('failed')) < round && performance.now() < deadline) await delay(10);
    assert.equal(await counted('failed'), round);
  }
  await tracing.stop();
  assert.equal(logs.length, 1, logs.join(''));
  assert.match(logs[0] ?? '', /traces are not delivered/);
  collector = await TestCollector.start();
});

test('the answer of a collector is not trusted, and never logged', async () => {
  collector.answer = (response) => {
    response.writeHead(400, 'canary-reason').end('canary-body');
  };
  const tracing = create();
  tracing.start('work').end();
  await tracing.stop();
  assert.equal(await counted('failed'), 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? '', /"reason":400/);
  assert.ok(!logs.join('').includes('canary'));
});

test('with a collector that never answers, memory and the stop are limited', async () => {
  collector.answer = () => undefined;
  const tracing = create({ limits: { spans: 10, sendTimeoutMs: 3_000, stopMs: 200 } });
  const beganAt = performance.now();
  for (let index = 0; index < 25; index += 1) tracing.start('work').end();
  await tracing.stop();
  assert.ok(performance.now() - beganAt < 1_500);
  assert.equal(await counted('dropped'), 15);
  assert.equal(await counted('sent'), 0);
});
