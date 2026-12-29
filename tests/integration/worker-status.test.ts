import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkerReport, WorkerStatus, WorkQueue } from '@relay/application';
import { withTenant } from '@relay/persistence';
import type { HandlerRegistry, TaskHandler } from '@relay/task-sdk';
import { createLogger } from '@relay/telemetry';
import { demoHandlers } from '@relay/worker/handlers';
import { Worker, type WorkerOptions } from '@relay/worker/worker';
import { TestEngine, waitFor, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
let workers: Worker[] = [];
let logs = '';
const logger = createLogger({
  service: 'test',
  level: 'info',
  destination: { write: (line: string) => void (logs += line) },
});
const extract = { type: 'demo.extract', version: 1 };

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  await engine.api.database.admin('DELETE FROM relay.worker_instances');
  tenant = await engine.tenant();
  logs = '';
});
afterEach(async () => {
  await Promise.all(workers.map((worker) => worker.stop()));
  workers = [];
  await engine.assertConsistent();
});

async function status(of: TestTenant = tenant): Promise<WorkerStatus> {
  const answer = await of.owner.call('GET', `/tenants/${of.id}/workers`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as WorkerStatus;
}
const report = (workerId: string, change: Partial<WorkerReport> = {}) =>
  engine.queue.report({ workerId, state: 'RUNNING', slots: 4, handlers: [extract], ...change });
/** Makes the last report of a worker older. */
const age = (workerId: string, by: string) =>
  engine.api.database.admin(
    `UPDATE relay.worker_instances SET last_seen_at = last_seen_at - $2::interval,
       started_at = started_at - $2::interval WHERE id = $1`,
    [workerId, by],
  );
const stateOf = async (workerId: string) =>
  (await status()).workers.find(({ id }) => id === workerId)?.state;
const reaches = (workerId: string, state: string) =>
  waitFor(state, async () => ((await stateOf(workerId)) === state ? true : undefined));

function startWorker(options: Partial<WorkerOptions> = {}): { id: string; worker: Worker } {
  const id = randomUUID();
  const worker = new Worker({
    workerId: id,
    queue: engine.queue,
    registry: always(() => Promise.resolve({})),
    logger,
    concurrency: 3,
    leaseMs: 30_000,
    heartbeatMs: 10_000,
    pollMs: { min: 10, max: 50 },
    drainMs: 5_000,
    ...options,
  });
  workers.push(worker);
  worker.start();
  return { id, worker };
}
const always = (handle: TaskHandler): HandlerRegistry => ({
  supported: demoHandlers.map(({ type, version }) => ({ type, version })),
  find: () => handle,
});

describe('a worker', () => {
  it('is shown while it runs, while it finishes its last task, and after it stopped', async () => {
    const task = Promise.withResolvers<Record<string, unknown>>();
    // Slower than the test, so that only the changes themselves can explain what is shown.
    const { id, worker } = startWorker({
      registry: always(() => task.promise),
      reportMs: 600_000,
    });
    await engine.runs(tenant, [{ id: 'a' }]);
    const busy = await waitFor('the task to run', async () => {
      const [shown] = (await status()).workers;
      return shown?.running === 1 ? shown : undefined;
    });
    assert.partialDeepStrictEqual(busy, { id, state: 'RUNNING', slots: 3 });
    assert.deepEqual(
      busy.taskTypes,
      demoHandlers
        .map(({ type, version }) => ({ type, version }))
        .toSorted((a, b) => (a.type < b.type ? -1 : 1)),
    );
    const stopped = worker.stop();
    try {
      await reaches(id, 'STOPPING');
    } finally {
      task.resolve({}); // Also after a failure, because the worker waits for it.
    }
    await stopped;
    assert.partialDeepStrictEqual((await status()).workers, [{ id, state: 'STOPPED', running: 0 }]);
  });

  it('reports again and again, and never goes back to an earlier state', async () => {
    const { id, worker } = startWorker({ reportMs: 20 });
    await reaches(id, 'RUNNING');
    const first = (await status()).workers[0]?.lastSeenAt ?? assert.fail();
    await waitFor('another report', async () => {
      const seen = (await status()).workers[0]?.lastSeenAt ?? '';
      return seen > first ? true : undefined;
    });
    await worker.stop();
    await report(id);
    assert.equal(await stateOf(id), 'STOPPED');
  });

  it('is silent after 30 seconds without a report, and gone after an hour', async () => {
    const [fresh, late] = [randomUUID(), randomUUID()];
    await Promise.all([report(fresh), report(late)]);
    await age(late, '29 seconds');
    assert.equal(await stateOf(late), 'RUNNING');
    await age(late, '1 second');
    assert.equal(await stateOf(late), 'SILENT');
    assert.equal(await stateOf(fresh), 'RUNNING');
    // It was only cut off for a while.
    await report(late);
    assert.equal(await stateOf(late), 'RUNNING');
    await age(late, '1 hour');
    assert.equal(await stateOf(late), undefined);
  });

  it('stays stopped, however long ago that was', async () => {
    const id = randomUUID();
    await report(id);
    await report(id, { state: 'STOPPED' });
    await age(id, '10 minutes');
    assert.equal(await stateOf(id), 'STOPPED');
  });

  it('works although its reports fail, and says so once', async () => {
    let reports = 0;
    const queue: WorkQueue = {
      ...engine.queue,
      report: () => {
        reports += 1;
        return Promise.reject(new Error('no reports today'));
      },
    };
    const { worker } = startWorker({ queue, reportMs: 5 });
    const [run] = await engine.runs(tenant, [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    await waitFor('the run to finish', async () =>
      (await engine.runStatus(run ?? '')) === 'SUCCEEDED' ? true : undefined,
    );
    await waitFor('some reports', () => Promise.resolve(reports > 3 || undefined));
    await worker.stop();
    assert.equal(logs.split('cannot report the state of this worker').length - 1, 1);
  });

  it('does not wait for a slow report before it works, and sends one at a time', async () => {
    const answer = Promise.withResolvers<true>();
    let open = 0;
    let most = 0;
    const states: string[] = [];
    const queue: WorkQueue = {
      ...engine.queue,
      report: async ({ state }) => {
        states.push(state);
        open += 1;
        most = Math.max(most, open);
        await answer.promise;
        open -= 1;
      },
    };
    const { worker } = startWorker({ queue, reportMs: 5 });
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    await waitFor('the run to finish', async () =>
      (await engine.runStatus(run ?? '')) === 'SUCCEEDED' ? true : undefined,
    );
    const stopped = worker.stop();
    await delay(50);
    answer.resolve(true);
    await stopped;
    assert.equal(most, 1);
    assert.deepEqual([states[0], states.at(-1)], ['RUNNING', 'STOPPED']);
  });
});

describe('the task types', () => {
  it('show what waits, what runs, and how many workers can take it', async () => {
    const [good, stopping, silent, other] = [1, 2, 3, 4].map(() => randomUUID());
    assert.ok(good && stopping && silent && other);
    await report(good);
    await report(stopping, { state: 'STOPPING' });
    await report(silent);
    await age(silent, '1 minute');
    // The type and the version belong together.
    await report(other, {
      handlers: [
        { type: 'demo.extract', version: 2 },
        { type: 'demo.fetch', version: 1 },
      ],
    });
    await engine.runs(tenant, [{ id: 'a' }, { id: 'b' }, { id: 'c', dependsOn: ['a'] }]);
    await engine.runs(tenant, [{ id: 'n', type: 'demo.notify' }]);
    const [task] = await engine.claim(good, 1, 30_000, [extract]);
    assert.ok(task);
    const { taskTypes, workers: shown } = await status();
    assert.partialDeepStrictEqual(taskTypes, [
      { ...extract, waiting: 1, running: 1, workers: 1 },
      { type: 'demo.notify', version: 1, waiting: 1, running: 0, workers: 0 },
    ]);
    assert.equal(taskTypes.length, 2);
    assert.match(taskTypes[1]?.waitingSince ?? '', /^\d{4}-.*\.\d{6}Z$/);
    assert.deepEqual(
      shown.map(({ id, running }) => [id, running]).sort(),
      [
        [good, 1],
        [stopping, 0],
        [silent, 0],
        [other, 0],
      ].sort(),
    );
    assert.deepEqual(
      shown.map(({ state }) => state),
      ['RUNNING', 'RUNNING', 'STOPPING', 'SILENT'],
    );
  });

  it('leave out what no worker may take, such as the tasks of a paused run', async () => {
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.equal((await status()).taskTypes.length, 1);
    await engine.control(tenant, run ?? '', 'pause');
    assert.deepEqual((await status()).taskTypes, []);
  });

  it('tell a tenant nothing about the work of another', async () => {
    const id = randomUUID();
    await report(id);
    await engine.runs(tenant, [{ id: 'a' }], 2);
    assert.equal((await engine.claim(id, 1)).length, 1);
    const stranger = await engine.tenant();
    const { workers: shown, taskTypes } = await status(stranger);
    assert.deepEqual(taskTypes, []);
    assert.partialDeepStrictEqual(shown, [{ id, state: 'RUNNING', running: 0 }]);
    assert.ok(!JSON.stringify(shown).includes(tenant.id));
  });
});

describe('the table of workers', () => {
  it('loses old rows when a worker starts, a bounded number at a time', async () => {
    await engine.api.database.admin(
      `INSERT INTO relay.worker_instances
       SELECT gen_random_uuid(), 'RUNNING', 1, '{}', '{}', now(),
         now() - CASE WHEN n <= 150 THEN interval '25 hours' ELSE interval '23 hours' END
       FROM generate_series(1, 160) n`,
    );
    const rows = async () =>
      (await engine.api.database.admin('SELECT 1 FROM relay.worker_instances')).rows.length;
    const id = randomUUID();
    await report(id);
    assert.equal(await rows(), 61);
    await report(id);
    assert.equal(await rows(), 61, 'only a start removes rows');
    await report(randomUUID());
    assert.equal(await rows(), 12);
  });

  it('shows at most 100 workers, running ones first', async () => {
    await engine.api.database.admin(
      `INSERT INTO relay.worker_instances
       SELECT gen_random_uuid(), 'STOPPED', 1, '{}', '{}', now() + n * interval '1 second', now()
       FROM generate_series(1, 120) n`,
    );
    const id = randomUUID();
    await report(id);
    const { workers: shown } = await status();
    assert.equal(shown.length, 100);
    assert.equal(shown[0]?.id, id);
  });

  it('can be read by the API and changed only through the function for workers', async () => {
    const id = randomUUID();
    await report(id);
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      const read = await client.query('SELECT id FROM relay.worker_instances');
      assert.deepEqual(read.rows, [{ id }]);
    });
    const denied = /permission denied/;
    const asApi = (sql: string) => engine.api.pool.query(sql);
    await assert.rejects(asApi("UPDATE relay.worker_instances SET state = 'STOPPED'"), denied);
    await assert.rejects(asApi('DELETE FROM relay.worker_instances'), denied);
    const call = `SELECT relay.report_worker('${id}', 'STOPPED', 1, '{}', '{}')`;
    await assert.rejects(asApi(call), denied);
    await assert.rejects(engine.schedulerPool.query(call), denied);
    await assert.rejects(engine.pool.query('SELECT 1 FROM relay.worker_instances'), denied);
    assert.equal(await stateOf(id), 'RUNNING');
  });

  it('refuses a report that makes no sense', async () => {
    for (const change of [{ slots: 0 }, { slots: 1001 }]) {
      await assert.rejects(report(randomUUID(), change));
    }
    assert.deepEqual((await status()).workers, []);
  });
});
