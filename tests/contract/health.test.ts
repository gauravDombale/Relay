import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildServer } from '@relay/api/server';
import { createLogger, type Readiness } from '@relay/telemetry';

const canary = 'canary-90cc12';

async function setup(readiness: Readiness = { ready: true, checks: { database: 'ok' } }) {
  const lines: string[] = [];
  const logger = createLogger({
    service: 'api',
    level: 'debug',
    destination: { write: (line: string) => void lines.push(line) },
  });
  const app = await buildServer({
    logger,
    probe: () => Promise.resolve(readiness),
    requestTimeoutMs: 500,
    ingress: { requestsPerMinute: 1_000, signInsPerMinute: 1_000, trustedProxies: [] },
  });
  return { app, lines };
}

test('health endpoints follow their contract', async () => {
  const { app } = await setup();
  const live = await app.inject('/health/live');
  assert.equal(live.statusCode, 200);
  assert.deepEqual(live.json(), { status: 'live' });
  const ready = await app.inject('/health/ready');
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), { status: 'ready', checks: { database: 'ok' } });

  const { app: down } = await setup({ ready: false, checks: { database: 'failed' } });
  const unavailable = await down.inject('/health/ready');
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { status: 'unavailable', checks: { database: 'failed' } });
  assert.equal((await down.inject('/health/live')).statusCode, 200);
});

test('errors are Problem Details with a stable code and the request ID', async () => {
  const { app } = await setup();
  app.post('/echo', () => ({}));
  const cases = [
    { response: await app.inject('/missing'), status: 404, code: 'NOT_FOUND' },
    {
      response: await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'application/json' },
        payload: '{broken',
      }),
      status: 400,
      code: 'INVALID_REQUEST',
    },
    {
      response: await app.inject({
        method: 'POST',
        url: '/echo',
        payload: { text: 'x'.repeat(1_300_000) },
      }),
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
    },
    {
      response: await app.inject({
        method: 'POST',
        url: '/echo',
        headers: { 'content-type': 'text/csv' },
        payload: 'a,b',
      }),
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
    },
  ];
  for (const { response, status, code } of cases) {
    assert.equal(response.statusCode, status);
    assert.match(response.headers['content-type'] ?? '', /^application\/problem\+json/);
    const body = response.json<Record<string, unknown>>();
    assert.equal(body['code'], code);
    assert.equal(body['status'], status);
    assert.equal(body['requestId'], response.headers['x-request-id']);
  }
});

test('an internal error reveals nothing to the client or the log', async () => {
  const { app, lines } = await setup();
  app.get('/fail', () => {
    throw new Error(`cannot reach postgres://relay:${canary}@db/relay`);
  });
  const response = await app.inject('/fail');
  assert.equal(response.statusCode, 500);
  assert.equal(response.json<Record<string, unknown>>()['code'], 'INTERNAL_ERROR');
  assert.ok(!response.body.includes('postgres'));
  assert.ok(lines.some((line) => line.includes('cannot reach')));
  assert.ok(!lines.join('').includes(canary));
});

test('request logs carry the request ID and route, never the query string', async () => {
  const { app, lines } = await setup();
  await app.inject({
    url: `/missing?code=${canary}`,
    headers: { 'x-request-id': 'client-id-1234', authorization: `Bearer ${canary}` },
  });
  const entry = JSON.parse(lines.at(-1) ?? '') as Record<string, unknown>;
  assert.equal(entry['requestId'], 'client-id-1234');
  assert.equal(entry['route'], 'unmatched');
  assert.equal(entry['status'], 404);
  assert.ok(!lines.join('').includes(canary));
});

test('an unsafe request ID from the client is replaced', async () => {
  const { app } = await setup();
  for (const value of ['short', 'x'.repeat(65), 'bad value here', 'a;b=c-12345']) {
    const response = await app.inject({ url: '/health/live', headers: { 'x-request-id': value } });
    assert.match(String(response.headers['x-request-id']), /^[0-9a-f-]{36}$/);
  }
});

test('a body that never finishes is cut off by the request timeout', async (t) => {
  const { app } = await setup();
  app.post('/echo', () => ({}));
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  const address = app.server.address();
  assert.ok(typeof address === 'object' && address !== null);
  const started = performance.now();
  const socket = connect(address.port, '127.0.0.1');
  socket.on('error', () => undefined);
  socket.write(
    'POST /echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n{\r\n',
  );
  let answer = '';
  socket.on('data', (chunk) => (answer += chunk.toString()));
  await new Promise((resolve) => socket.once('close', resolve));
  assert.match(answer, /^HTTP\/1\.1 408/);
  assert.ok(performance.now() - started < 5_000);
});

test('a refusal waits for the rest of the request, so that the sender can still read it', async () => {
  const { app } = await setup();
  app.post('/echo', () => ({}));
  app.post('/private', { onRequest: (_, reply) => void reply.code(401).send({}) }, () => ({}));
  await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const { port } = app.server.address() as AddressInfo;
    const chunk = (bytes: number) => `${bytes.toString(16)}\r\n${'x'.repeat(bytes)}\r\n`;
    const chunked = 'transfer-encoding: chunked';
    const cases = [
      {
        path: '/private',
        length: 'content-length: 9000',
        parts: ['x'.repeat(8_000), 'x'.repeat(1_000)],
        status: 401,
      },
      {
        path: '/private',
        length: chunked,
        parts: [chunk(8_000), `${chunk(1_000)}0\r\n\r\n`],
        status: 401,
      },
      {
        path: '/echo',
        type: 'text/csv',
        length: chunked,
        parts: [chunk(8_000), `${chunk(1_000)}0\r\n\r\n`],
        status: 415,
      },
      {
        path: '/echo',
        length: chunked,
        parts: [chunk(1_210_000), `${chunk(1_000)}0\r\n\r\n`],
        status: 413,
      },
    ];
    for (const { path, type = 'application/json', length, parts, status } of cases) {
      const socket = connect(port, '127.0.0.1');
      let answer = '';
      let failure: Error | undefined;
      socket.on('data', (data) => (answer += data.toString()));
      socket.on('error', (error) => (failure = error));
      const closed = once(socket, 'close').catch(() => undefined);
      // As the console asks for it.
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\ncontent-type: ${type}\r\n${length}\r\n\r\n`,
      );
      const name = `${path} ${status} ${length}`;
      const [first = '', rest] = parts;
      socket.write(first);
      if (rest !== undefined) {
        await Promise.race([closed, delay(200)]);
        assert.equal(answer, '', `${name}: answered too early`);
        socket.write(rest);
      }
      await closed;
      assert.match(answer, new RegExp(`^HTTP/1.1 ${status} `), name);
      assert.equal(failure, undefined, name);
    }
  } finally {
    await app.close();
  }
});

test('a refusal does not wait for more than the console ever forwards', async () => {
  const { app, lines } = await setup();
  app.post('/echo', () => ({}));
  await app.listen({ host: '127.0.0.1', port: 0 });
  try {
    const { port } = app.server.address() as AddressInfo;
    const bytes = 3_000_000;
    // Neither request ends. Waiting for that would be a 408, or no answer at all.
    for (const rest of [
      `transfer-encoding: chunked\r\n\r\n${bytes.toString(16)}\r\n${'x'.repeat(bytes)}`,
      'content-length: 9000000\r\n\r\nx',
    ]) {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => undefined);
      socket.resume();
      const closed = new Promise((resolve) => socket.once('close', resolve));
      socket.write(
        `POST /echo HTTP/1.1\r\nHost: x\r\nConnection: close\r\ncontent-type: application/json\r\n${rest}`,
      );
      await closed;
    }
    const done = lines.filter((line) => line.includes('request completed'));
    assert.deepEqual(
      done.map((line) => (JSON.parse(line) as { status: number }).status),
      [413, 413],
    );
  } finally {
    await app.close();
  }
});
