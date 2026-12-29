import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { Person } from '../support/api.ts';
import { field } from '../support/api.ts';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';
import { StreamReader } from '../support/stream.ts';

// Over real connections, because an injected request has no slow client and no disconnect.

let engine: TestEngine;
let origin: string;
let tenant: TestTenant;

const chain: TestNode[] = [
  { id: 'a' },
  { id: 'b', dependsOn: ['a'] },
  { id: 'c', dependsOn: ['b'] },
];
const numbers = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);

before(async () => {
  engine = await TestEngine.start({
    streamLimits: { intervalMs: 50, batch: 3, total: 8, perIdentity: 5 },
    streamTimes: { heartbeatMs: 100, recheckMs: 200, stalledMs: 300 },
  });
  await engine.api.app.listen({ host: '127.0.0.1', port: 0 });
  const address = engine.api.app.server.address();
  assert.ok(typeof address === 'object' && address !== null);
  origin = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  await engine.stop();
});
afterEach(async () => {
  // Also after a failure, or the next tests would wait for the places that this one took.
  await Promise.all(opened.splice(0).map((reader) => reader.leave()));
});
beforeEach(async () => {
  // Every test starts with all places free, which also proves that earlier ones were given back.
  await waitFor('all streams to end', () =>
    Promise.resolve(
      (engine.api.streams.size === 0 && engine.api.streams.watched === 0) || undefined,
    ),
  );
  await engine.hideOldWork();
  tenant = await engine.tenant();
});

const pathOf = (run: string, of = tenant) => `/api/v1/tenants/${of.id}/runs/${run}/events/stream`;
const opened: StreamReader[] = [];
async function open(url: string, headers: Record<string, string>): Promise<StreamReader> {
  const reader = await StreamReader.open(url, headers);
  opened.push(reader);
  return reader;
}
const follow = (run: string, headers: Record<string, string> = {}, query = '', who?: Person) =>
  open(`${origin}${pathOf(run)}${query}`, { cookie: (who ?? tenant.owner).cookie, ...headers });
async function start(nodes = chain): Promise<string> {
  const [run] = await engine.runs(tenant, nodes);
  assert.ok(run);
  return run;
}
/** Does the next task of the run, which adds a few events. */
async function step(end: 'succeed' | 'fail' = 'succeed'): Promise<void> {
  const worker = randomUUID();
  const [task] = await engine.claim(worker, 1);
  assert.ok(task);
  await engine[end](worker, task);
}
const stored = async (run: string) => {
  const answer = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}/events`);
  return (answer.body as { items: { seq: string }[] }).items;
};
/** Adds events that nothing else would produce in such numbers. */
async function addEvents(run: string, count: number, size: number): Promise<number> {
  const added = await engine.api.database.admin(
    `WITH moved AS (
       UPDATE relay.workflow_runs SET next_event_seq = next_event_seq + $2 WHERE id = $1
       RETURNING tenant_id, id, next_event_seq - $2 AS first
     ), added AS (
       INSERT INTO relay.run_events (tenant_id, run_id, seq, type, payload, at)
       SELECT tenant_id, id, first + n, 'TEST', jsonb_build_object('text', repeat('x', $3)),
         clock_timestamp()
       FROM moved, generate_series(0, $2 - 1) n
     )
     SELECT (first + $2 - 1)::int AS last FROM moved`,
    [run, count, size],
  );
  return Number(added.rows[0]?.['last']);
}

describe('a stream', () => {
  it('sends what happened, then what happens, and ends with the run', async () => {
    const run = await start();
    const reader = await follow(run);
    assert.equal(reader.status, 200);
    assert.match(reader.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(reader.headers.get('cache-control'), 'no-store, no-transform');
    await reader.until('the first event', () => reader.seqs.length === 1);
    await reader.until('a heartbeat', () => reader.has('heartbeat'));
    for (let task = 0; task < chain.length; task += 1) {
      const seen = reader.seqs.length;
      await step();
      await reader.until('news', () => reader.seqs.length > seen);
    }
    await reader.closed;
    assert.equal(reader.messages.at(-1)?.event, 'end');
    const events = await stored(run);
    assert.deepEqual(
      reader.messages.filter(({ event }) => event === 'message').map(({ data }) => data),
      events,
      'the same as in the list of events',
    );
    assert.deepEqual(reader.seqs, numbers(1, events.length));
  });

  it('continues after a lost connection without a gap and without a repeat (F20)', async () => {
    const tasks = 12;
    const run = await start(Array.from({ length: tasks }, (_, index) => ({ id: `t${index}` })));
    const seen: number[] = [];
    for (let connection = 1; connection <= tasks; connection += 1) {
      const last = seen.at(-1);
      const headers: Record<string, string> =
        last === undefined ? {} : { 'last-event-id': String(last) };
      // The address stays the same, as in a browser. The header must win.
      const reader = await follow(run, headers, '?after=0');
      // The connection is lost somewhere between the events of this task.
      const work = step();
      const enough = connection === tasks ? Infinity : 1 + (connection % 2);
      await reader.until('news', () => reader.seqs.length >= enough || reader.isClosed);
      assert.equal(reader.has('end'), connection === tasks);
      await reader.leave();
      await work;
      seen.push(...reader.seqs);
    }
    assert.deepEqual(seen, numbers(1, (await stored(run)).length));
  });

  it('serves clients at different places with one reader for the run', async () => {
    const run = await start();
    await step();
    const count = (await stored(run)).length;
    const early = await follow(run);
    await early.until('the old events', () => early.seqs.length === count);
    const late = await follow(run, {}, '?after=2');
    const latest = await follow(run, { 'last-event-id': String(count) });
    assert.equal(engine.api.streams.size, 3);
    assert.equal(engine.api.streams.watched, 1);
    await step();
    await step();
    await Promise.all([early.closed, late.closed, latest.closed]);
    const end = (await stored(run)).length;
    assert.deepEqual(early.seqs, numbers(1, end));
    assert.deepEqual(late.seqs, numbers(3, end));
    assert.deepEqual(latest.seqs, numbers(count + 1, end));
    for (const reader of [early, late, latest]) assert.ok(reader.has('end'));
  });

  it('ends at once if the run has finished and the client knows everything', async () => {
    const run = await start([{ id: 'a' }]);
    await step();
    const { length } = await stored(run);
    const reader = await follow(run, { 'last-event-id': String(length) });
    await reader.closed;
    assert.deepEqual(
      reader.messages.map(({ event }) => event),
      ['end'],
    );
  });

  it('asks for a fresh start when events are missing', async () => {
    const run = await start();
    await step();
    const { length } = await stored(run);
    const remove = 'DELETE FROM relay.run_events WHERE run_id = $1 AND seq <= $2';
    await engine.api.database.admin(remove, [run, 2]);
    const cases = [
      { after: 0, end: 'resync' }, // Event 1 is gone.
      { after: 1, end: 'resync' }, // Event 2 is gone.
      { after: length + 5, end: 'resync' }, // Such an event was never written.
    ];
    for (const { after: position, end } of cases) {
      const reader = await follow(run, {}, `?after=${position}`);
      await reader.closed;
      assert.equal(reader.messages.at(-1)?.event, end, String(position));
      assert.deepEqual(reader.seqs, []);
    }
    const complete = await follow(run, {}, '?after=2');
    await complete.until('the rest', () => complete.seqs.length === length - 2);
    assert.ok(!complete.has('resync'));
    await engine.api.database.admin(remove, [run, length]);
    const behind = await follow(run, {}, '?after=2');
    await behind.closed;
    assert.ok(behind.has('resync'), 'also when no event at all is left');
    await complete.leave();
  });

  it('ends when the database does not answer, and continues afterwards', async () => {
    const run = await start();
    const reader = await follow(run);
    await reader.until('the first event', () => reader.seqs.length === 1);
    // Longer than the API's lock timeout, so that a read fails.
    const lock = engine.api.database.admin(
      `DO $$ BEGIN LOCK TABLE relay.run_events IN ACCESS EXCLUSIVE MODE; PERFORM pg_sleep(1.5); END $$`,
    );
    await reader.closed;
    assert.ok(!reader.has('end'), 'a failure must not look like the end of the run');
    await lock;
    await step();
    const next = await follow(run, { 'last-event-id': '1' });
    await next.until('news', () => next.seqs.length >= 2);
    assert.equal(next.seqs[0], 2);
    await next.leave();
  });
});

describe('access to a stream', () => {
  it('is refused like every other read', async () => {
    const run = await start();
    const url = `${origin}${pathOf(run)}`;
    const status = async (address: string, headers: Record<string, string>) => {
      const answer = await fetch(address, { headers });
      await answer.body?.cancel();
      assert.match(answer.headers.get('content-type') ?? '', /problem\+json/);
      return answer.status;
    };
    const { cookie } = tenant.owner;
    const stranger = await engine.tenant();
    const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, ['workflow:read']);
    assert.equal(await status(url, {}), 401);
    assert.equal(await status(url, { cookie: stranger.owner.cookie }), 404);
    assert.equal(
      await status(`${origin}${pathOf(run, stranger)}`, { cookie: stranger.owner.cookie }),
      404,
      "another tenant's run in the own tenant's address",
    );
    assert.equal(await status(`${origin}${pathOf(randomUUID())}`, { cookie }), 404);
    assert.equal(await status(url, { authorization: `Bearer ${secret}` }), 403);
    for (const id of ['x', '-1', '01', '9'.repeat(19), '1 OR 1=1']) {
      assert.equal(await status(url, { cookie, 'last-event-id': id }), 400, id);
      assert.equal(await status(`${url}?after=${encodeURIComponent(id)}`, { cookie }), 400, id);
    }
    assert.equal(engine.api.streams.size, 0, 'a refusal keeps no place');
  });

  it('ends soon after it was withdrawn', async () => {
    const run = await start();
    const leaver = await engine.api.member(tenant.owner, tenant.id, `l-${run.slice(-8)}`, 'viewer');
    const other = await engine.api.member(tenant.owner, tenant.id, `o-${run.slice(-8)}`, 'viewer');
    const token = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:read']);
    const [member, session, program, owner] = await Promise.all([
      follow(run, {}, '', leaver),
      follow(run, {}, '', other),
      open(`${origin}${pathOf(run)}`, { authorization: `Bearer ${token.secret}` }),
      follow(run),
    ]);
    const base = `/tenants/${tenant.id}`;
    assert.equal((await tenant.owner.call('DELETE', `${base}/members/${leaver.id}`)).status, 204);
    assert.equal((await tenant.owner.call('DELETE', `${base}/api-tokens/${token.id}`)).status, 204);
    const headers = { cookie: other.cookie, 'x-csrf-token': other.csrf };
    assert.equal((await engine.api.send('POST', '/auth/logout', headers)).status, 204);
    await Promise.all([member.closed, session.closed, program.closed]);
    await step();
    await owner.until('news', () => owner.seqs.length > 1);
    for (const reader of [member, session, program]) {
      assert.equal(reader.status, 200);
      assert.ok(!reader.has('end'));
      assert.ok(reader.seqs.length <= 1, 'nothing after the access ended');
    }
    await owner.leave();
  });
});

describe('limits of streams', () => {
  it('hold per person and in total, and a place is free again after leaving', async () => {
    const run = await start();
    const own = await Promise.all(numbers(1, 5).map(() => follow(run)));
    const refused = await fetch(`${origin}${pathOf(run)}`, {
      headers: { cookie: tenant.owner.cookie },
    });
    assert.equal(refused.status, 429);
    assert.equal(field(await refused.json(), 'code'), 'TOO_MANY_STREAMS');
    assert.ok(refused.headers.get('retry-after'));

    const member = await engine.api.member(tenant.owner, tenant.id, `m-${run.slice(-8)}`, 'viewer');
    const others = await Promise.all(numbers(1, 3).map(() => follow(run, {}, '', member)));
    assert.ok(others.every(({ status }) => status === 200));
    const full = await follow(run, {}, '', member);
    assert.equal(full.status, 429, 'all eight places are taken');

    await own[0]?.leave();
    await waitFor('the place', () => Promise.resolve(engine.api.streams.size === 7 || undefined));
    const again = await follow(run);
    assert.equal(again.status, 200);
    await Promise.all([...own, ...others, again].map((reader) => reader.leave()));
  });

  it('do not let many simultaneous requests take more places', async () => {
    const run = await start();
    const readers = await Promise.all(numbers(1, 20).map(() => follow(run)));
    assert.equal(readers.filter(({ status }) => status === 200).length, 5);
    await Promise.all(readers.map((reader) => reader.leave()));
  });

  it('give the place back when a client leaves before the answer', async () => {
    const run = await start();
    for (let index = 0; index < 20; index += 1) {
      const socket = connect(Number(new URL(origin).port), '127.0.0.1');
      socket.on('error', () => undefined);
      socket.write(
        `GET ${pathOf(run)} HTTP/1.1\r\nHost: x\r\nCookie: ${tenant.owner.cookie}\r\n\r\n`,
      );
      await new Promise((resolve) => setImmediate(resolve));
      socket.destroy();
    }
    // `beforeEach` of the next test and this check would wait for a lost place for ever.
    await waitFor('all places', () => Promise.resolve(engine.api.streams.size === 0 || undefined));
  });

  it('drop a client that takes nothing, while the others get everything', async () => {
    const run = await start();
    const count = 4_000;
    const last = await addEvents(run, count, 4_000);
    const socket = connect(Number(new URL(origin).port), '127.0.0.1');
    socket.on('error', () => undefined);
    socket.pause();
    socket.write(
      `GET ${pathOf(run)} HTTP/1.1\r\nHost: x\r\nCookie: ${tenant.owner.cookie}\r\n\r\n`,
    );
    await waitFor('the slow client', () =>
      Promise.resolve(engine.api.streams.size === 1 || undefined),
    );
    const reader = await follow(run);
    await reader.until('every event', () => reader.seqs.length >= last);
    assert.deepEqual(reader.seqs, numbers(1, last));
    await waitFor('the slow client to be dropped', () =>
      Promise.resolve(engine.api.streams.size === 1 || undefined),
    );
    const dropped = engine.api
      .logs()
      .split('\n')
      .filter((line) => line.includes('its client takes nothing'))
      .map((line) => JSON.parse(line) as { bufferedBytes: number });
    const [{ bufferedBytes } = assert.fail('the reason was not logged')] = dropped;
    // Two buffers of 16 kB and a few events of 4 kB. All events together are 16 MB.
    assert.ok(bufferedBytes > 0 && bufferedBytes < 100_000, `${bufferedBytes} bytes in memory`);
    await reader.leave();
    socket.destroy();
  });
});

describe('stopping the server', () => {
  it('ends every stream instead of waiting for it', async () => {
    const run = await start();
    const reader = await follow(run);
    await reader.until('the first event', () => reader.seqs.length === 1);
    const started = performance.now();
    await engine.api.app.close();
    await reader.closed;
    assert.ok(performance.now() - started < 2_000);
    assert.ok(!reader.has('end'));
  });
});
