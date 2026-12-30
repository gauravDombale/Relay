import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { DueSchedule } from '@relay/application';
import {
  createRecoveryQueue,
  createScheduleQueue,
  createTenantStores,
  withTenant,
  withTransaction,
} from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { createLogger, Metrics } from '@relay/telemetry';
import { assertProblem, field, type Answer } from '../support/api.ts';
import { TestEngine, waitFor, type TestTenant } from '../support/engine.ts';

const minute = 60_000;
const worker = randomUUID();
let engine: TestEngine;
let tenant: TestTenant;
let workflowId: string;
let logs = '';
const logger = createLogger({
  service: 'test',
  level: 'info',
  destination: { write: (line: string) => void (logs += line) },
});

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  await admin('DELETE FROM relay.workflow_schedules');
  tenant = await engine.tenant();
  workflowId = await workflow(tenant);
  logs = '';
});
afterEach(async () => {
  await engine.assertConsistent();
});

const admin = async (text: string, values: unknown[] = []) =>
  (await engine.api.database.admin(text, values)).rows;
const queue = () => createScheduleQueue(engine.schedulerPool);
const newScheduler = (metrics = new Metrics(), schedules = queue()): Scheduler =>
  new Scheduler({
    queue: createRecoveryQueue(engine.schedulerPool),
    schedules,
    logger,
    sweepMs: 50,
    reconcileMs: 50,
    ...engine.retention(),
    metrics,
  });

async function workflow(of: TestTenant): Promise<string> {
  const base = `/tenants/${of.id}/workflows`;
  const definition = {
    schemaVersion: 1,
    inputSchema: { type: 'object', properties: { day: { type: 'string' } } },
    nodes: [{ id: 'a', type: 'demo.extract', handlerVersion: 1 }],
  };
  const created = await of.owner.call('POST', base, { name: 'Report', definition });
  const id = field(created.body, 'id');
  const match = { 'if-match': '"1"' };
  const published = await of.owner.call('POST', `${base}/${id}/publish`, undefined, match);
  assert.equal(published.status, 201, JSON.stringify(published.body));
  return id;
}

const body = (more: object = {}) => ({
  name: `S ${randomUUID()}`,
  workflowId,
  cron: '* * * * *',
  timeZone: 'UTC',
  input: { day: 'monday' },
  ...more,
});
const base = (of = tenant) => `/tenants/${of.id}/schedules`;
async function create(more: object = {}): Promise<string> {
  const created = await tenant.owner.call('POST', base(), body(more));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return field(created.body, 'id');
}
const get = (id: string) => tenant.owner.call('GET', `${base()}/${id}`);
const post = (id: string, change: string) => tenant.owner.call('POST', `${base()}/${id}/${change}`);

/** The start of the current minute, by the database's clock. Waits if the minute ends soon. */
const thisMinute = () =>
  waitFor('a minute that does not end soon', async () => {
    const [row] = await admin(`SELECT (extract(epoch FROM clock_timestamp()) * 1000)::text AS now`);
    const now = Number(row?.['now']);
    return now % minute < 50_000 ? now - (now % minute) : undefined;
  });
/** Makes a schedule due since `ago` minutes before the current one. */
async function makeDue(id: string, ago = 0): Promise<number> {
  const at = (await thisMinute()) - ago * minute;
  await admin('UPDATE relay.workflow_schedules SET next_fire_at = $2 WHERE id = $1', [
    id,
    new Date(at).toISOString(),
  ]);
  return at;
}
async function firings(id: string) {
  const found = await admin(
    `SELECT (extract(epoch FROM scheduled_at) * 1000)::float8 AS at, status, reason, run_id,
       (extract(epoch FROM missed_since) * 1000)::float8 AS missed
     FROM relay.schedule_firings WHERE schedule_id = $1 ORDER BY scheduled_at`,
    [id],
  );
  return found.map((row) => ({
    at: Number(row['at']),
    result: String(row['reason'] ?? row['status']),
    run: row['run_id'],
    missed: row['missed'],
  }));
}
const results = async (id: string) => (await firings(id)).map(({ result }) => result);
const runCount = async (of = tenant) =>
  Number(
    (await admin('SELECT count(*) FROM relay.workflow_runs WHERE tenant_id = $1', [of.id]))[0]?.[
      'count'
    ],
  );
const setLimit = (column: string, value: number) =>
  admin(`UPDATE relay.tenant_limits SET ${column} = $2 WHERE tenant_id = $1`, [tenant.id, value]);
const refuseRuns = () => setLimit('max_stored_bytes', 1);
const allowRuns = () => setLimit('max_stored_bytes', 1e9);
/** Lets the waiting firings be tried now, not in 10 seconds. */
const retryNow = () =>
  admin(`UPDATE relay.workflow_schedules SET backlog_retry_at = clock_timestamp()
         WHERE backlog_retry_at IS NOT NULL`);
async function finishRuns(): Promise<void> {
  for (const task of await engine.claim(worker)) await engine.succeed(worker, task);
}

describe('a due schedule', () => {
  it('starts one run with its version and input, and moves to the next time', async () => {
    const id = await create();
    const at = await makeDue(id);
    await newScheduler().fireSchedules();
    const [firing, ...more] = await firings(id);
    assert.deepEqual(more, []);
    assert.partialDeepStrictEqual(firing, { at, result: 'STARTED', missed: null });
    const run = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${String(firing?.run)}`);
    assert.partialDeepStrictEqual(run.body, {
      workflowId,
      version: 1,
      status: 'QUEUED',
      input: { day: 'monday' },
    });
    const next = new Date(at + minute).toISOString().replace('Z', '000Z');
    assert.partialDeepStrictEqual((await get(id)).body, {
      nextFireAt: next,
      lastRunId: firing?.run,
      waiting: 0,
      revision: 1,
    });
    await newScheduler().fireSchedules();
    assert.equal(await runCount(), 1, 'not due again');
    await finishRuns();
    assert.equal(await engine.runStatus(String(firing?.run)), 'SUCCEEDED');
    const audit = await admin(
      `SELECT actor_kind, actor_id, request_id FROM relay.audit_events
       WHERE tenant_id = $1 AND action = 'run.start'`,
      [tenant.id],
    );
    assert.deepEqual(audit, [
      { actor_kind: 'system', actor_id: null, request_id: `schedule:${id}` },
    ]);
  });

  it('starts one run although several schedulers see it (F16)', async () => {
    const ids = await Promise.all(Array.from({ length: 20 }, () => create()));
    for (const id of ids) await makeDue(id);
    const due = await queue().dueSchedules(100);
    assert.equal(due.length, 20);
    // Every scheduler has seen every schedule as due before any of them fires.
    const seen = {
      ...queue(),
      dueSchedules: () => Promise.resolve(due),
    };
    await Promise.all([1, 2, 3, 4].map(() => newScheduler(new Metrics(), seen).fireSchedules()));
    for (const id of ids) assert.deepEqual(await results(id), ['STARTED']);
    assert.equal(await runCount(), 20);
  });

  it('is not moved back by a scheduler that looked earlier and was slower', async () => {
    const id = await create({ overlap: 'ALLOW' });
    const at = await makeDue(id, 3);
    const [due] = await queue().dueSchedules(100);
    assert.ok(due);
    const late = { fireAt: at + 2 * minute, nextAt: at + 3 * minute };
    assert.equal(await queue().fire(due, late), 'STARTED');
    const early = { fireAt: at, nextAt: at + minute };
    assert.equal(await queue().fire(due, early), undefined);
    assert.partialDeepStrictEqual(await firings(id), [{ at: late.fireAt }]);
    assert.equal((await queue().dueSchedules(100))[0]?.dueAt, late.nextAt);
  });

  it('is fired by the running loop of two schedulers, once', async () => {
    const id = await create();
    await makeDue(id);
    const schedulers = [newScheduler(), newScheduler()];
    for (const scheduler of schedulers) scheduler.start();
    await waitFor('a firing', async () => ((await firings(id)).length > 0 ? true : undefined));
    await Promise.all(schedulers.map((scheduler) => scheduler.stop()));
    // A minute may begin during the test. No time may appear twice, and the key ensures that.
    assert.equal(await runCount(), (await results(id)).filter((r) => r === 'STARTED').length);
  });

  it('leaves nothing behind if its last statement fails', async () => {
    const id = await create();
    await makeDue(id);
    const [due] = await queue().dueSchedules(100);
    assert.ok(due);
    await admin(`CREATE FUNCTION relay.break_it() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'broken'; END $$`);
    await admin('GRANT EXECUTE ON FUNCTION relay.break_it TO PUBLIC');
    await admin(`CREATE TRIGGER break_it BEFORE UPDATE OF next_fire_at ON relay.workflow_schedules
      FOR EACH ROW EXECUTE FUNCTION relay.break_it()`);
    const before = await engine.snapshot();
    try {
      await newScheduler().fireSchedules(); // Reports the problem and goes on.
      assert.match(logs, /cannot fire a schedule/);
    } finally {
      await admin('DROP TRIGGER break_it ON relay.workflow_schedules');
      await admin('DROP FUNCTION relay.break_it');
    }
    assert.deepEqual(await engine.snapshot(), before);
    assert.deepEqual(await firings(id), []);
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(id), ['STARTED']);
  });

  it('is not held up by one that fails', async () => {
    const [broken, good] = [await create(), await create()];
    await makeDue(broken, 5);
    await makeDue(good);
    await admin(`UPDATE relay.workflow_schedules SET cron = 'not a cron' WHERE id = $1`, [broken]);
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(good), ['STARTED']);
    assert.deepEqual(await firings(broken), []);
    assert.match(logs, /cannot be read any more/);
  });
});

describe('after a downtime (F17)', () => {
  it('FIRE_ONCE runs the latest missed time only', async () => {
    const id = await create({ misfire: 'FIRE_ONCE' });
    const since = await makeDue(id, 180);
    await newScheduler().fireSchedules();
    const [firing, ...more] = await firings(id);
    assert.deepEqual(more, []);
    assert.ok(firing);
    assert.equal(firing.result, 'STARTED');
    assert.equal(firing.at, since + 180 * minute);
    assert.equal(firing.missed, since);
    assert.equal(await runCount(), 1);
  });

  it('SKIP runs none of them, and records that', async () => {
    // Once a day, so that its latest time is at least an hour ago.
    const hour = (new Date(await thisMinute()).getUTCHours() + 22) % 24;
    const id = await create({ misfire: 'SKIP', cron: `0 ${hour} * * *` });
    await admin(
      `UPDATE relay.workflow_schedules SET next_fire_at = next_fire_at - interval '3 days'
       WHERE id = $1`,
      [id],
    );
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(id), ['MISSED']);
    assert.equal(await runCount(), 0);
    const [later] = await admin(
      'SELECT next_fire_at > clock_timestamp() AS later FROM relay.workflow_schedules WHERE id = $1',
      [id],
    );
    assert.equal(later?.['later'], true);
  });

  it('SKIP still runs a time that is only a little late', async () => {
    const id = await create({ misfire: 'SKIP' });
    await makeDue(id);
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(id), ['STARTED']);
  });
});

describe('while the previous run is open', () => {
  it('SKIP starts no run, until that run has ended', async () => {
    const id = await create();
    const at = await makeDue(id, 2);
    const fire = async (step: number) => {
      const [due] = await queue().dueSchedules(100);
      assert.ok(due);
      const [fireAt, nextAt] = [at + step * minute, at + (step + 1) * minute];
      return queue().fire(due, { fireAt, nextAt });
    };
    assert.equal(await fire(0), 'STARTED');
    assert.equal(await fire(1), 'OVERLAP');
    await finishRuns();
    assert.equal(await fire(2), 'STARTED');
    assert.equal(await runCount(), 2);
  });

  it('ALLOW starts another', async () => {
    const id = await create({ overlap: 'ALLOW' });
    for (const ago of [1, 0]) {
      const at = await makeDue(id, ago);
      const [due] = await queue().dueSchedules(100);
      assert.ok(due);
      assert.equal(await queue().fire(due, { fireAt: at, nextAt: at + minute }), 'STARTED');
    }
    assert.equal(await runCount(), 2);
  });
});

describe('when a limit refuses the run', () => {
  const cases = [
    ['open runs', () => setLimit('max_open_runs', 1), () => setLimit('max_open_runs', 50)],
    ['stored data', () => setLimit('max_stored_bytes', 1), () => setLimit('max_stored_bytes', 1e9)],
    [
      'waiting work in the system',
      () => admin('UPDATE relay.system_limits SET max_ready_tasks = 1'),
      () => admin('UPDATE relay.system_limits SET max_ready_tasks = 100000'),
    ],
  ] as const;
  for (const [name, refuse, allow] of cases) {
    it(`the firing waits and starts later (${name})`, async () => {
      const other = await tenant.owner.call(
        'POST',
        `/tenants/${tenant.id}/workflows/${workflowId}/runs`,
        { input: {} },
        { 'idempotency-key': randomUUID() },
      );
      assert.equal(other.status, 202);
      const id = await create();
      const at = await makeDue(id);
      await refuse();
      try {
        await newScheduler().fireSchedules();
        assert.deepEqual(await results(id), ['PENDING']);
        assert.partialDeepStrictEqual((await get(id)).body, { waiting: 1, lastRunId: null });
        await newScheduler().fireSchedules();
        await retryNow();
        await newScheduler().fireSchedules();
        assert.deepEqual(await results(id), ['PENDING'], 'still no room');
      } finally {
        await allow();
      }
      assert.deepEqual(await queue().schedulesWithBacklog(100), [], 'not again at once');
      await retryNow();
      await newScheduler().fireSchedules();
      assert.partialDeepStrictEqual(await firings(id), [{ at, result: 'STARTED' }]);
      assert.equal(await runCount(), 2);
    });
  }

  it('at most ten wait, in order, and further ones are skipped with an alert', async () => {
    const id = await create({ overlap: 'ALLOW' });
    await refuseRuns();
    const first = await makeDue(id, 11);
    const metrics = new Metrics();
    for (let step = 0; step < 12; step += 1) {
      const [due] = await queue().dueSchedules(100);
      assert.ok(due);
      const plan = { fireAt: first + step * minute, nextAt: first + (step + 1) * minute };
      if (step < 11) await queue().fire(due, plan);
      else await newScheduler(metrics).fireSchedules();
    }
    assert.deepEqual(await results(id), [
      ...Array<string>(10).fill('PENDING'),
      'BACKLOG_FULL',
      'BACKLOG_FULL',
    ]);
    assert.match(await metrics.render(), /firings_total\{[^}]*result="BACKLOG_FULL"[^}]*\} 1/);
    assert.match(logs, /"level":"?(error|50)/);
    await setLimit('max_open_runs', 1);
    await allowRuns();
    await retryNow();
    assert.equal(await queue().retryFiring(tenant.id, id), 'STARTED');
    assert.equal(await queue().retryFiring(tenant.id, id), 'PENDING', 'only one has room');
    assert.deepEqual((await results(id)).slice(0, 3), ['STARTED', 'PENDING', 'PENDING']);
    await setLimit('max_open_runs', 50);
    await retryNow();
    for (let left = 9; left > 0; left -= 1) {
      assert.equal(await queue().retryFiring(tenant.id, id), 'STARTED');
    }
    assert.equal(await queue().retryFiring(tenant.id, id), undefined);
    assert.equal(await runCount(), 10);
  });

  it('a new time waits behind those that wait, although there is room again', async () => {
    const id = await create({ overlap: 'ALLOW' });
    await refuseRuns();
    const at = await makeDue(id, 1);
    const [due] = await queue().dueSchedules(100);
    assert.ok(due);
    assert.equal(await queue().fire(due, { fireAt: at, nextAt: at + minute }), 'PENDING');
    await allowRuns();
    const [again] = await queue().dueSchedules(100);
    assert.ok(again);
    const plan = { fireAt: at + minute, nextAt: at + 2 * minute };
    assert.equal(await queue().fire(again, plan), 'PENDING');
    await retryNow();
    assert.equal(await queue().retryFiring(tenant.id, id), 'STARTED');
    assert.deepEqual(await results(id), ['STARTED', 'PENDING']);
  });

  it('two schedulers do not start the same waiting firing twice', async () => {
    const id = await create();
    await refuseRuns();
    await makeDue(id);
    await newScheduler().fireSchedules();
    await allowRuns();
    await retryNow();
    const tried = await Promise.all([1, 2, 3, 4].map(() => queue().retryFiring(tenant.id, id)));
    assert.deepEqual(
      tried.filter((result) => result !== undefined),
      ['STARTED'],
    );
    assert.equal(await runCount(), 1);
  });

  it('disabling gives up what waits', async () => {
    const id = await create();
    await refuseRuns();
    await makeDue(id);
    await newScheduler().fireSchedules();
    assert.partialDeepStrictEqual((await post(id, 'disable')).body, { waiting: 0 });
    await allowRuns();
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(id), ['DISABLED']);
    assert.equal(await runCount(), 0);
  });
});

describe('an edit and a firing at the same moment', () => {
  const plan = (at: number) => ({ fireAt: at, nextAt: at + minute });
  async function dueOne(): Promise<{ id: string; at: number; due: DueSchedule }> {
    const id = await create();
    const at = await makeDue(id);
    const [due] = await queue().dueSchedules(100);
    return { id, at, due: due ?? assert.fail() };
  }

  it('the firing does nothing after a disable, an edit or a delete', async () => {
    for (const change of [
      (id: string) => post(id, 'disable'),
      (id: string) =>
        tenant.owner.call('PUT', `${base()}/${id}`, body({ input: {} }), { 'if-match': '"1"' }),
      (id: string) => tenant.owner.call('DELETE', `${base()}/${id}`),
    ]) {
      const { id, at, due } = await dueOne();
      assert.ok((await change(id)).status < 300);
      assert.equal(await queue().fire(due, plan(at)), undefined);
      assert.deepEqual(await firings(id), []);
      await tenant.owner.call('DELETE', `${base()}/${id}`);
    }
    assert.equal(await runCount(), 0);
  });

  it('a firing does not wait for an edit in progress, and fires afterwards', async () => {
    const { id, at, due } = await dueOne();
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.workflow_schedules WHERE id = $1 FOR UPDATE', [id]);
      assert.equal(await queue().fire(due, plan(at)), undefined);
    });
    assert.equal(await queue().fire(due, plan(at)), 'STARTED');
  });

  it('an edit waits for a firing in progress, and does not fire the time again', async () => {
    const { id, at, due } = await dueOne();
    let disabling: Promise<Answer> | undefined;
    await withTransaction(engine.schedulerPool, async (client) => {
      await client.query('SELECT relay.fire_schedule($1, $2, $3, $4, $5, $6)', [
        tenant.id,
        id,
        due.revision,
        new Date(at),
        new Date(at),
        new Date(at + minute),
      ]);
      disabling = post(id, 'disable');
      await waitFor('the edit to wait', async () => {
        const waiting = await admin(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
           AND query LIKE '%workflow_schedules%FOR UPDATE%'`,
        );
        return waiting[0];
      });
    });
    assert.equal((await disabling)?.status, 200);
    assert.deepEqual(await results(id), ['STARTED']);
    assert.partialDeepStrictEqual((await get(id)).body, { enabled: false, nextFireAt: null });
  });

  it('a time that is due already is not lost by changing something else', async () => {
    const { id } = await dueOne();
    const saved = await tenant.owner.call('PUT', `${base()}/${id}`, body({ name: 'New name' }), {
      'if-match': '"1"',
    });
    assert.equal(saved.status, 200);
    await newScheduler().fireSchedules();
    assert.deepEqual(await results(id), ['STARTED']);
  });
});

describe('the scheduler role', () => {
  it('cannot fire a time that has not come, or go back', async () => {
    const id = await create();
    const at = await makeDue(id, 1);
    const [due] = await queue().dueSchedules(100);
    assert.ok(due);
    for (const plan of [
      { fireAt: at + 60 * minute, nextAt: at + 61 * minute },
      { fireAt: at - minute, nextAt: at + minute },
      { fireAt: at, nextAt: at },
      { fireAt: undefined, nextAt: at - minute },
    ]) {
      await assert.rejects(queue().fire(due, plan), { code: '22023' });
    }
    assert.deepEqual(await firings(id), []);
  });

  it('cannot start runs in any other way, and the API cannot pretend to be the system', async () => {
    const [version] = await admin('SELECT id FROM relay.workflow_versions WHERE workflow_id = $1', [
      workflowId,
    ]);
    const call = `SELECT * FROM relay.create_run($1, 'system', NULL, NULL, 'x', NULL, NULL, $2, '{}',
      NULL, NULL, NULL)`;
    const values = [tenant.id, version?.['id']];
    await assert.rejects(engine.schedulerPool.query(call, values), { code: '42501' });
    await assert.rejects(
      withTenant(engine.api.pool, tenant.id, (client) => client.query(call, values)),
      { code: 'RL003' },
    );
    assert.equal(await runCount(), 0);
  });
});

describe('managing schedules', () => {
  it('creates, reads, replaces and deletes one, and audits every change', async () => {
    const request = body({
      name: 'Nightly',
      cron: ' 30  2 * * MON-fri ',
      timeZone: 'europe/berlin',
    });
    const created = await tenant.owner.call('POST', base(), request);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.headers['etag'], '"1"');
    const id = field(created.body, 'id');
    assert.partialDeepStrictEqual(created.body, {
      name: 'Nightly',
      workflowId,
      workflowName: 'Report',
      version: 1,
      cron: '30 2 * * MON-fri',
      timeZone: 'Europe/Berlin',
      misfire: 'FIRE_ONCE',
      overlap: 'SKIP',
      enabled: true,
      waiting: 0,
      input: { day: 'monday' },
    });
    assert.deepEqual((await get(id)).body, created.body);
    const url = `${base()}/${id}`;
    assertProblem(await tenant.owner.call('PUT', url, request), 428, 'PRECONDITION_REQUIRED');
    const change = body({ name: 'Weekly', cron: '0 6 * * 1', overlap: 'ALLOW', misfire: 'SKIP' });
    const saved = await tenant.owner.call('PUT', url, change, { 'if-match': '"1"' });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.partialDeepStrictEqual(saved.body, {
      name: 'Weekly',
      cron: '0 6 * * 1',
      overlap: 'ALLOW',
      misfire: 'SKIP',
      revision: 2,
    });
    assert.match(field(saved.body, 'nextFireAt'), /T06:00:00.000000Z$/);
    const stale = await tenant.owner.call('PUT', url, change, { 'if-match': '"1"' });
    assertProblem(stale, 412, 'REVISION_MISMATCH');
    assert.partialDeepStrictEqual((await post(id, 'disable')).body, {
      enabled: false,
      nextFireAt: null,
      revision: 3,
    });
    assert.partialDeepStrictEqual((await post(id, 'disable')).body, { revision: 3 });
    assert.partialDeepStrictEqual((await post(id, 'enable')).body, { enabled: true, revision: 4 });
    const list = await tenant.owner.call('GET', base());
    const one = Object.entries((await get(id)).body ?? {}).filter(([name]) => name !== 'input');
    assert.deepEqual(list.body, { items: [Object.fromEntries(one)], nextCursor: null });
    assert.equal((await tenant.owner.call('DELETE', url)).status, 204);
    assertProblem(await tenant.owner.call('DELETE', url), 404, 'NOT_FOUND');
    assertProblem(await get(id), 404, 'NOT_FOUND');
    const audit = await admin(
      `SELECT action FROM relay.audit_events WHERE tenant_id = $1 AND resource_id = $2
       ORDER BY at`,
      [tenant.id, id],
    );
    assert.deepEqual(
      audit.map((row) => row['action']),
      ['create', 'update', 'disable', 'enable', 'delete'].map((action) => `schedule.${action}`),
    );
  });

  it('keeps its version when a newer one is published', async () => {
    const id = await create();
    const url = `/tenants/${tenant.id}/workflows/${workflowId}`;
    const definition = {
      schemaVersion: 1,
      inputSchema: { type: 'object', required: ['other'] },
      nodes: [{ id: 'b', type: 'demo.extract', handlerVersion: 1 }],
    };
    await tenant.owner.call('PATCH', `${url}/draft`, { definition }, { 'if-match': '"1"' });
    const second = await tenant.owner.call('POST', `${url}/publish`, undefined, {
      'if-match': '"2"',
    });
    assert.equal(second.status, 201);
    await makeDue(id);
    await newScheduler().fireSchedules();
    const [firing] = await firings(id);
    assert.deepEqual(Object.keys(await engine.states(String(firing?.run))), ['a']);
    const refused = await tenant.owner.call('POST', base(), body());
    assertProblem(refused, 422, 'INVALID_INPUT');
    assert.equal((await tenant.owner.call('POST', base(), body({ version: 1 }))).status, 201);
  });

  it('refuses what could never run', async () => {
    const cases: [object, number, string, RegExp][] = [
      [{ cron: '61 * * * *' }, 422, 'INVALID_INPUT', /minute is not valid/],
      [{ cron: '0 0 30 2 *' }, 422, 'INVALID_INPUT', /does not exist/],
      [{ timeZone: 'Mars/Base' }, 422, 'INVALID_INPUT', /name of a time zone/],
      [{ input: { day: 5 } }, 422, 'INVALID_INPUT', /day/],
      [{ workflowId: randomUUID() }, 404, 'NOT_FOUND', /workflow/],
      [{ version: 7 }, 404, 'NOT_FOUND', /version/],
      [{ misfire: 'ALL' }, 400, 'INVALID_REQUEST', /misfire/],
      [{ enabled: true }, 400, 'INVALID_REQUEST', /./],
    ];
    for (const [change, status, code, message] of cases) {
      const refused = await tenant.owner.call('POST', base(), body(change));
      assertProblem(refused, status, code);
      assert.match(JSON.stringify(refused.body), message);
    }
    assert.deepEqual(await admin('SELECT 1 FROM relay.workflow_schedules'), []);
  });

  it('a repeated request does not add a second schedule', async () => {
    const request = body();
    const both = await Promise.all([1, 2].map(() => tenant.owner.call('POST', base(), request)));
    assert.deepEqual(both.map(({ status }) => status).sort(), [201, 409]);
    const refused = both.find(({ status }) => status === 409);
    assert.ok(refused);
    assertProblem(refused, 409, 'NAME_TAKEN');
  });

  it('stops at the limit, also when two requests want the last place', async () => {
    await setLimit('max_schedules', 2);
    await create();
    const both = await Promise.all([1, 2].map(() => tenant.owner.call('POST', base(), body())));
    assert.deepEqual(both.map(({ status }) => status).sort(), [201, 429]);
  });

  it('lists what happened at each time, in pages', async () => {
    const id = await create();
    for (const ago of [2, 1, 0]) {
      const at = await makeDue(id, ago);
      const [due] = await queue().dueSchedules(100);
      assert.ok(due);
      await queue().fire(due, { fireAt: at, nextAt: at + minute });
    }
    const url = `${base()}/${id}/firings`;
    const all = await tenant.owner.call('GET', url);
    const first = await tenant.owner.call('GET', `${url}?limit=2`);
    const next = await tenant.owner.call(
      'GET',
      `${url}?limit=2&cursor=${field(first.body, 'nextCursor')}`,
    );
    const items = ({ body: found }: Answer): readonly unknown[] => {
      assert.ok(typeof found === 'object' && found !== null && 'items' in found);
      assert.ok(Array.isArray(found.items));
      return found.items;
    };
    assert.equal(items(all).length, 3);
    assert.deepEqual([...items(first), ...items(next)], items(all));
    assert.partialDeepStrictEqual(items(all), [
      { status: 'SKIPPED', reason: 'OVERLAP' },
      { status: 'SKIPPED', reason: 'OVERLAP' },
      { status: 'STARTED', missedSince: null },
    ]);
  });

  it('is for admins and owners. Viewers can look, and other tenants see nothing', async () => {
    const id = await create();
    const url = `${base()}/${id}`;
    const answers = async (person: { call: TestTenant['owner']['call'] }) => {
      const statuses: number[] = [];
      for (const [method, path, payload] of [
        ['GET', url, undefined],
        ['GET', `${url}/firings`, undefined],
        ['POST', base(), body()],
        ['PUT', url, body()],
        ['POST', `${url}/disable`, undefined],
        ['POST', `${url}/enable`, undefined],
        ['DELETE', url, undefined],
      ] as const) {
        const { status } = await person.call(method, path, payload, { 'if-match': '"1"' });
        statuses.push(status);
      }
      return statuses;
    };
    const member = (role: string) =>
      engine.api.member(tenant.owner, tenant.id, `${role}-${randomUUID().slice(0, 8)}`, role);
    const refused = [200, 200, 403, 403, 403, 403, 403];
    assert.deepEqual(await answers(await member('viewer')), refused);
    assert.deepEqual(await answers(await member('editor')), refused);
    const token = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:read', 'run:write']);
    assert.deepEqual(
      await answers({
        call: (method, path, payload, headers) =>
          engine.api.send(
            method,
            `/api/v1${path}`,
            { authorization: `Bearer ${token.secret}`, ...headers },
            payload,
          ),
      }),
      refused,
    );
    const stranger = await engine.tenant();
    assert.deepEqual(await answers(stranger.owner), Array(7).fill(404));
    const elsewhere = `${base(stranger)}/${id}`;
    assertProblem(await stranger.owner.call('GET', elsewhere), 404, 'NOT_FOUND');
    assertProblem(await stranger.owner.call('DELETE', elsewhere), 404, 'NOT_FOUND');
    const theirs = await createTenantStores(engine.api.pool).inTenant(stranger.id, (store) =>
      store.listSchedules({ limit: 10 }),
    );
    assert.deepEqual(theirs, []);
    const foreign = await stranger.owner.call('POST', base(stranger), body());
    assertProblem(foreign, 404, 'NOT_FOUND');
    assert.deepEqual(await answers(await member('admin')), [200, 200, 201, 200, 200, 200, 204]);
  });
});
