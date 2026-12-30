import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '@relay/api/server';
import { createLogger, Metrics } from '@relay/telemetry';

const proxy = '192.0.2.1';
const visitor = '198.51.100.7';

async function setup(trustedProxies: readonly string[] = []) {
  const lines: string[] = [];
  const metrics = new Metrics();
  const app = await buildServer({
    logger: createLogger({
      service: 'api',
      level: 'info',
      destination: { write: (line: string) => void lines.push(line) },
    }),
    probe: () => Promise.resolve({ ready: true, checks: {} }),
    metrics,
    ingress: { requestsPerMinute: 5, signInsPerMinute: 2, trustedProxies },
  });
  app.get('/work', () => ({}));
  app.get('/auth/login', () => ({}));
  app.post('/auth/logout', () => ({}));
  const warnings = () => lines.filter((line) => line.includes('"level":"warn"'));
  return { app, metrics, lines, warnings };
}

interface Caller {
  readonly from?: string;
  readonly forwardedFor?: string;
  readonly accept?: string;
}

async function ask(app: FastifyInstance, url: string, caller: Caller = {}) {
  return app.inject({
    method: url === '/auth/logout' ? 'POST' : 'GET',
    url,
    remoteAddress: caller.from ?? visitor,
    headers: {
      ...(caller.forwardedFor !== undefined && { 'x-forwarded-for': caller.forwardedFor }),
      ...(caller.accept !== undefined && { accept: caller.accept }),
    },
  });
}

/** The statuses of `count` requests, one after the other. */
async function statuses(
  app: FastifyInstance,
  url: string,
  count: number,
  caller: (index: number) => Caller = () => ({}),
): Promise<number[]> {
  const answers: number[] = [];
  for (let index = 0; index < count; index += 1) {
    answers.push((await ask(app, url, caller(index))).statusCode);
  }
  return answers;
}

const freezeTime = (t: TestContext): void => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
};

test('one address is refused after its limit, and others are still served', async (t) => {
  freezeTime(t);
  const { app } = await setup();
  assert.deepEqual(await statuses(app, '/work', 6), [200, 200, 200, 200, 200, 429]);
  assert.equal((await ask(app, '/work', { from: '198.51.100.8' })).statusCode, 200);

  t.mock.timers.tick(20_000);
  const refused = await ask(app, '/work');
  assert.equal(refused.statusCode, 429);
  assert.equal(refused.headers['retry-after'], '40');
  assert.match(String(refused.headers['content-type']), /^application\/problem\+json/);
  assert.partialDeepStrictEqual(refused.json(), { status: 429, code: 'TOO_MANY_REQUESTS' });

  t.mock.timers.tick(40_000);
  assert.equal((await ask(app, '/work')).statusCode, 200);
});

test('unknown addresses and health checks count too', async (t) => {
  freezeTime(t);
  const { app } = await setup();
  assert.deepEqual(await statuses(app, '/missing', 6), [404, 404, 404, 404, 404, 429]);
  assert.equal((await ask(app, '/health/ready')).statusCode, 429);
  // A health check of the same container comes from its own address.
  assert.equal((await ask(app, '/health/ready', { from: '127.0.0.1' })).statusCode, 200);
});

test('signing in has its own, lower limit', async (t) => {
  freezeTime(t);
  const { app } = await setup();
  assert.deepEqual(await statuses(app, '/auth/login', 3), [200, 200, 429]);
  // Work that is already open goes on, and signing out always belongs to it.
  assert.equal((await ask(app, '/work')).statusCode, 200);
  assert.equal((await ask(app, '/auth/logout')).statusCode, 200);
  const page = await ask(app, '/auth/login', { accept: 'text/html,*/*' });
  assert.equal(page.statusCode, 303);
  assert.equal(page.headers.location, '/sign-in?problem=TOO_MANY_REQUESTS');
});

test('an address that the caller made up changes nothing', async (t) => {
  freezeTime(t);
  const { app } = await setup();
  const forged = (index: number) => ({ forwardedFor: `203.0.113.${index}` });
  assert.deepEqual(await statuses(app, '/work', 6, forged), [200, 200, 200, 200, 200, 429]);
});

test('visitors behind a trusted proxy are told apart, by what the proxy itself saw', async (t) => {
  freezeTime(t);
  const { app } = await setup([proxy]);
  // The proxy adds the last entry. Everything before it is the visitor's own claim.
  const forged = (index: number) => ({
    from: proxy,
    forwardedFor: `203.0.113.${index}, ${visitor}`,
  });
  assert.deepEqual(await statuses(app, '/work', 6, forged), [200, 200, 200, 200, 200, 429]);
  const other = { from: proxy, forwardedFor: '198.51.100.8' };
  assert.equal((await ask(app, '/work', other)).statusCode, 200);
});

test('one IPv6 customer cannot use a new address for each request', async (t) => {
  freezeTime(t);
  const { app } = await setup();
  const same = (index: number) => ({ from: `2001:db8:0:1::${index + 1}` });
  assert.deepEqual(await statuses(app, '/work', 6, same), [200, 200, 200, 200, 200, 429]);
  assert.equal((await ask(app, '/work', { from: '2001:db8:0:2::1' })).statusCode, 200);
  // The same IPv4 address, written as a dual-stack socket reports it.
  await statuses(app, '/work', 5, () => ({ from: '198.51.100.9' }));
  assert.equal((await ask(app, '/work', { from: '::ffff:198.51.100.9' })).statusCode, 429);
});

test('a flood is counted, but does not flood the log', async (t) => {
  freezeTime(t);
  const { app, metrics, lines, warnings } = await setup();
  await statuses(app, '/work', 5);
  const before = lines.length;
  await statuses(app, '/work', 50);
  assert.equal(lines.length, before + 1);
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0] ?? '', /198\.51\.100\.7/);
  const text = await metrics.render();
  assert.match(text, /relay_api_limited_total\{limit="requests"\} 50/);
  assert.ok(!text.includes(visitor));
});

test('a proxy that nobody configured is reported once', async (t) => {
  freezeTime(t);
  const { app, warnings } = await setup();
  await statuses(app, '/work', 3, () => ({ from: proxy, forwardedFor: visitor }));
  assert.equal(warnings().length, 1);
  assert.match(warnings()[0] ?? '', /TRUSTED_PROXIES/);
  assert.ok(!(warnings()[0] ?? '').includes(visitor));
});

test('every answer tells browsers to treat it as data and nothing else', async () => {
  const { app } = await setup();
  for (const url of ['/work', '/missing', '/health/live']) {
    const { headers } = await ask(app, url, { from: '192.0.2.9' });
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
    assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(headers['access-control-allow-origin'], undefined);
    assert.equal(headers['server'], undefined);
    assert.equal(headers['x-powered-by'], undefined);
  }
});
