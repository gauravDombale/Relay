import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRecoveryQueue, createScheduleQueue, withTenant } from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { createLogger, Metrics } from '@relay/telemetry';
import { assertProblem, field } from '../support/api.ts';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

const worker = randomUUID();
let engine: TestEngine;
let tenant: TestTenant;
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
  tenant = await engine.tenant();
  logs = '';
});
afterEach(async () => {
  await engine.assertConsistent();
});

const admin = async (text: string, values: unknown[] = []) =>
  (await engine.api.database.admin(text, values)).rows;
const queue = () => createRecoveryQueue(engine.schedulerPool);
const newScheduler = (metrics = new Metrics(), recovery = queue()): Scheduler =>
  new Scheduler({
    queue: recovery,
    schedules: createScheduleQueue(engine.schedulerPool),
    logger,
    sweepMs: 50,
    reconcileMs: 50,
    ...engine.retention(),
    metrics,
    random: () => 0,
  });
async function start(nodes: readonly TestNode[], of = tenant): Promise<string> {
  const [run] = await engine.runs(of, nodes);
  return run ?? assert.fail();
}
/** Moves the deadline to the past, or by a positive number of seconds to the future. */
const setDeadline = (run: string, seconds = -1) =>
  admin(
    `UPDATE relay.workflow_runs
     SET deadline_at = clock_timestamp() + $2 * interval '1 second' WHERE id = $1`,
    [run, seconds],
  );
const timeouts = async (run: string) =>
  admin(
    `SELECT actor_kind, actor_id, details FROM relay.audit_events
     WHERE tenant_id = $1 AND action = 'run.timeout' AND resource_id = $2`,
    [tenant.id, run],
  );
const shown = async (run: string) =>
  (await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}`)).body;

describe('a run that passes its deadline (F21)', () => {
  it('is cancelled by a running scheduler, at the time that its workflow sets', async () => {
    const settings = { runTimeoutMs: 1_000 };
    const [run] = await engine.runs(tenant, [{ id: 'a' }], 1, {}, settings);
    assert.ok(run);
    const scheduler = newScheduler();
    scheduler.start();
    try {
      await waitFor('the timeout', async () =>
        (await engine.runStatus(run)) === 'CANCELLED' ? true : undefined,
      );
    } finally {
      await scheduler.stop();
    }
    const [times] = await admin(
      `SELECT deadline_at = created_at + interval '1 second' AS exact,
         finished_at >= deadline_at AS after FROM relay.workflow_runs WHERE id = $1`,
      [run],
    );
    assert.deepEqual(times, { exact: true, after: true });
  });

  it('starts nothing further, says why, and is audited as the system', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    await setDeadline(run);
    const metrics = new Metrics();
    await newScheduler(metrics).sweep();
    assert.partialDeepStrictEqual(await shown(run), {
      status: 'CANCELLED',
      cancelReason: 'RUN_TIMEOUT',
      unfinished: 0,
    });
    assert.deepEqual(await engine.events(run), [
      'RUN_CREATED',
      'RUN_CANCELLING',
      'TASK_CANCELLED a',
      'TASK_CANCELLED b',
      'RUN_CANCELLED',
    ]);
    assert.deepEqual(await timeouts(run), [
      { actor_kind: 'system', actor_id: null, details: { status: 'CANCELLED' } },
    ]);
    assert.match(await metrics.render(), /relay_scheduler_run_timeouts_total 1/);
    assert.deepEqual(await engine.claim(worker), []);
    await newScheduler().sweep();
    assert.equal((await timeouts(run)).length, 1, 'only once');
  });

  it('asks running tasks to stop, and discards their results', async () => {
    const run = await start([{ id: 'a' }, { id: 'b' }]);
    const claimed = await engine.claim(worker); // In any order.
    const [a, b] = ['a', 'b'].map((node) => claimed.find(({ nodeId }) => nodeId === node));
    assert.ok(a && b);
    await engine.succeed(worker, a);
    await setDeadline(run);
    await newScheduler().sweep();
    assert.equal(await engine.runStatus(run), 'CANCELLING');
    const heartbeat = await engine.queue.heartbeat(worker, b, 30_000);
    assert.equal(heartbeat.result, 'CANCEL_REQUESTED');
    assert.equal(await engine.succeed(worker, b), 'ACCEPTED');
    assert.deepEqual(await engine.states(run), { a: 'SUCCEEDED', b: 'CANCELLED' });
    assert.partialDeepStrictEqual(await shown(run), {
      status: 'CANCELLED',
      cancelReason: 'RUN_TIMEOUT',
    });
  });

  it('ends in one sweep although its worker was lost, without another attempt', async () => {
    const run = await start([{ id: 'a' }]);
    await engine.claim(worker, 1, 100);
    await setDeadline(run);
    await delay(120);
    await newScheduler().sweep();
    assert.equal(await engine.runStatus(run), 'CANCELLED');
    assert.ok(!(await engine.events(run)).includes('TASK_RETRY_SCHEDULED a'));
  });

  it('is cancelled while it is paused, because paused time counts', async () => {
    const run = await start([{ id: 'a' }]);
    await engine.control(tenant, run, 'pause');
    await setDeadline(run);
    await newScheduler().sweep();
    assert.equal(await engine.runStatus(run), 'CANCELLED');
  });

  it('can be continued by a rerun, which gets its full time again', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const [a] = await engine.claim(worker);
    assert.ok(a);
    await engine.succeed(worker, a);
    await setDeadline(run);
    await newScheduler().sweep();
    const rerun = await tenant.owner.call(
      'POST',
      `/tenants/${tenant.id}/runs/${run}/rerun`,
      { mode: 'FROM_FAILED' },
      { 'idempotency-key': randomUUID() },
    );
    assert.equal(rerun.status, 202, JSON.stringify(rerun.body));
    const id = field(rerun.body, 'id');
    await newScheduler().sweep();
    assert.deepEqual(await engine.states(id), { a: 'SUCCEEDED', b: 'READY' });
    assert.equal(await engine.runStatus(id), 'QUEUED');
  });

  it('tells a real timeout apart from a person who writes the same reason', async () => {
    const run = await start([{ id: 'a' }]);
    const refused = await engine.cancel(tenant, run, { reason: 'RUN_TIMEOUT' });
    assertProblem(refused, 422, 'INVALID_INPUT');
    assert.equal(await engine.runStatus(run), 'QUEUED');
  });
});

describe('a run that is not overdue', () => {
  it('is left alone, also if the scheduler asks for it', async () => {
    const [open, done, cancelling] = [
      await start([{ id: 'a' }]),
      await start([{ id: 'a' }]),
      await start([{ id: 'a' }]),
    ];
    for (const task of await engine.claim(worker)) {
      if (task.runId === done) await engine.succeed(worker, task);
    }
    await engine.cancel(tenant, cancelling, { reason: 'by hand' });
    await setDeadline(cancelling);
    const before = await engine.snapshot();
    assert.deepEqual(await queue().overdueRuns(100), []);
    for (const runId of [open, done, cancelling, randomUUID()]) {
      assert.equal(await queue().expireRun({ tenantId: tenant.id, runId }), false);
    }
    assert.deepEqual(await engine.snapshot(), before);
    assert.partialDeepStrictEqual(await shown(cancelling), { cancelReason: 'by hand' });
  });

  it('cannot be named with the wrong tenant', async () => {
    const run = await start([{ id: 'a' }]);
    await setDeadline(run);
    const stranger = await engine.tenant();
    assert.equal(await queue().expireRun({ tenantId: stranger.id, runId: run }), false);
    assert.equal(await engine.runStatus(run), 'QUEUED');
    await newScheduler().sweep();
  });
});

describe('at the same moment', () => {
  it('several schedulers cancel each run once', async () => {
    const runs = await engine.runs(tenant, [{ id: 'a' }], 15);
    for (const run of runs) await setDeadline(run);
    const listed = await queue().overdueRuns(100);
    assert.equal(listed.length, 15);
    // Every scheduler has seen every run as overdue before any of them acts.
    const seen = { ...queue(), overdueRuns: () => Promise.resolve(listed) };
    await Promise.all([1, 2, 3, 4].map(() => newScheduler(new Metrics(), seen).sweep()));
    for (const run of runs) {
      assert.equal(await engine.runStatus(run), 'CANCELLED');
      assert.equal((await timeouts(run)).length, 1);
    }
  });

  it('the last result and the timeout let the first one win', async () => {
    for (const resultFirst of [true, false]) {
      const run = await start([{ id: 'a' }]);
      const [task] = await engine.claim(worker);
      assert.ok(task);
      await setDeadline(run);
      const result = ['complete_task', () => engine.succeed(worker, task)] as const;
      const timeout = [
        'expire_run',
        () => queue().expireRun({ tenantId: tenant.id, runId: run }),
      ] as const;
      const answers = resultFirst
        ? await engine.inOrder<unknown, unknown>(tenant, result, timeout)
        : await engine.inOrder<unknown, unknown>(tenant, timeout, result);
      assert.deepEqual(answers, resultFirst ? ['ACCEPTED', false] : [true, 'ACCEPTED']);
      assert.equal(await engine.runStatus(run), resultFirst ? 'SUCCEEDED' : 'CANCELLED');
      assert.equal((await timeouts(run)).length, resultFirst ? 0 : 1);
    }
  });
});

describe('one tenant', () => {
  it('with many overdue runs does not hide those of others', async () => {
    const many = await engine.runs(tenant, [{ id: 'a' }], 25);
    for (const run of many) await setDeadline(run, -60);
    const other = await engine.tenant();
    const run = await start([{ id: 'a' }], other);
    await setDeadline(run);
    const listed = await queue().overdueRuns(100);
    assert.equal(listed.filter(({ tenantId }) => tenantId === tenant.id).length, 20);
    assert.ok(listed.some(({ runId }) => runId === run));
    await newScheduler().sweep();
    await newScheduler().sweep();
    assert.deepEqual(await queue().overdueRuns(100), []);
  });

  it('that is locked does not hold up others', async () => {
    const blocked = [await start([{ id: 'a' }]), await start([{ id: 'a' }])];
    const other = await engine.tenant();
    const free = await start([{ id: 'a' }], other);
    for (const run of blocked) await setDeadline(run, -60);
    await setDeadline(free);
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      await newScheduler().sweep();
      assert.equal(await engine.runStatus(free), 'CANCELLED');
    });
    assert.equal(logs.match(/cannot cancel an overdue run/g)?.length, 1, 'tried once per pass');
    await newScheduler().sweep();
    for (const run of blocked) assert.equal(await engine.runStatus(run), 'CANCELLED');
  });
});

it('a failure in one part of the sweep does not stop the others', async () => {
  const run = await start([{ id: 'a' }]);
  await engine.claim(worker, 1, 100);
  await delay(120);
  const broken = { ...queue(), overdueRuns: () => Promise.reject(new Error('broken')) };
  await assert.rejects(newScheduler(new Metrics(), broken).sweep(), {
    message: 'The sweep is not complete',
    cause: [new Error('broken')],
  });
  assert.deepEqual(await engine.states(run), { a: 'READY' });
});

it('leaves nothing behind if its last statement fails', async () => {
  const run = await start([{ id: 'a' }]);
  await setDeadline(run);
  await admin(`CREATE FUNCTION relay.break_it() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'broken'; END $$`);
  await admin('GRANT EXECUTE ON FUNCTION relay.break_it TO PUBLIC');
  await admin(`CREATE TRIGGER break_it BEFORE INSERT ON relay.audit_events
    FOR EACH ROW EXECUTE FUNCTION relay.break_it()`);
  const before = await engine.snapshot();
  try {
    await newScheduler().sweep();
    assert.match(logs, /cannot cancel an overdue run/);
  } finally {
    await admin('DROP TRIGGER break_it ON relay.audit_events');
    await admin('DROP FUNCTION relay.break_it');
  }
  assert.deepEqual(await engine.snapshot(), before);
  await newScheduler().sweep();
  assert.equal(await engine.runStatus(run), 'CANCELLED');
});
