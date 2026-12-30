import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Completion } from '@relay/application';
import { createRecoveryQueue, createScheduleQueue, withTransaction } from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { createLogger } from '@relay/telemetry';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
let scheduler: Scheduler;
let logs = '';
const worker = randomUUID();
const logger = createLogger({
  service: 'test',
  level: 'info',
  destination: { write: (line: string) => void (logs += line) },
});

before(async () => {
  engine = await TestEngine.start();
  scheduler = newScheduler();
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

/** Without jitter, every retry waits exactly 0 ms. */
const newScheduler = (random = () => 0): Scheduler =>
  new Scheduler({
    queue: createRecoveryQueue(engine.schedulerPool),
    schedules: createScheduleQueue(engine.schedulerPool),
    logger,
    sweepMs: 50,
    reconcileMs: 50,
    ...engine.retention(),
    random,
  });
async function startRun(nodes: readonly TestNode[]): Promise<string> {
  const [run] = await engine.runs(tenant, nodes);
  return run ?? assert.fail();
}
async function claimOne(leaseMs?: number): Promise<ClaimedTask> {
  const [task] = await engine.claim(worker, 1, leaseMs);
  return task ?? assert.fail('nothing to claim');
}
const attempts = async (run: string) =>
  (
    await engine.api.database.admin(
      `SELECT attempt_no, outcome, error ->> 'code' AS code FROM relay.task_attempts
       WHERE run_id = $1 ORDER BY started_at, attempt_no`,
      [run],
    )
  ).rows;
const retry: Completion = {
  next: 'RETRY_WAIT',
  delayMs: 0,
  error: { code: 'TRANSIENT', message: 'try again' },
};

describe('a lost worker', () => {
  it('is noticed, and another worker finishes the task (F4)', async () => {
    const run = await startRun([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const lost = await claimOne(100);
    await delay(120);
    await scheduler.sweep(); // Recovers the attempt, and releases the retry at once.
    const again = await claimOne();
    assert.equal(again.taskId, lost.taskId);
    assert.equal(BigInt(again.fence), BigInt(lost.fence) + 1n);
    assert.equal(await engine.succeed(worker, again), 'ACCEPTED');
    assert.deepEqual(await attempts(run), [
      { attempt_no: 1, outcome: 'LEASE_EXPIRED', code: 'LEASE_EXPIRED' },
      { attempt_no: 2, outcome: 'SUCCEEDED', code: null },
    ]);
    assert.deepEqual(await engine.events(run), [
      'RUN_CREATED',
      'RUN_STARTED',
      'TASK_STARTED a',
      'TASK_RETRY_SCHEDULED a',
      'TASK_READY a',
      'TASK_STARTED a',
      'TASK_SUCCEEDED a',
      'TASK_READY b',
    ]);
  });

  it('cannot report its result after recovery, before or after the next claim (F6)', async () => {
    await startRun([{ id: 'a' }]);
    const lost = await claimOne(100);
    await delay(120);
    await scheduler.sweep();
    for (const again of [undefined, await claimOne()]) {
      const before = await engine.snapshot();
      assert.equal(await engine.succeed(worker, lost), 'STALE');
      assert.equal((await engine.queue.heartbeat(worker, lost, 30_000)).result, 'LOST');
      assert.deepEqual(await engine.snapshot(), before, again?.taskId);
    }
  });

  it('never causes an uncertain payment to be repeated', async () => {
    const run = await startRun([
      { id: 'pay', type: 'demo.charge' },
      { id: 'after', dependsOn: ['pay'] },
    ]);
    await claimOne(100);
    await delay(120);
    await scheduler.sweep();
    assert.deepEqual(await engine.states(run), { pay: 'FAILED', after: 'SKIPPED' });
    assert.equal(await engine.runStatus(run), 'FAILED');
    assert.deepEqual(await attempts(run), [
      { attempt_no: 1, outcome: 'LEASE_EXPIRED', code: 'REVIEW_REQUIRED' },
    ]);
  });

  it('uses up attempts, so a task that kills its workers ends', async () => {
    const run = await startRun([{ id: 'a', maxAttempts: 2 }]);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await claimOne(100);
      await delay(120);
      await scheduler.sweep();
    }
    assert.equal(await engine.runStatus(run), 'FAILED');
    assert.equal((await attempts(run)).length, 2);
  });

  it('is told apart from an attempt that used all its time', async () => {
    const run = await startRun([{ id: 'a', timeoutMs: 100 }]);
    await claimOne(30_000);
    await delay(120);
    await scheduler.sweep();
    assert.partialDeepStrictEqual(await attempts(run), [{ outcome: 'TIMEOUT', code: 'TIMEOUT' }]);
  });
});

describe('a sweep', () => {
  it('leaves healthy attempts and retries that are not due alone', async () => {
    await startRun([{ id: 'a' }, { id: 'b' }]);
    const waiting = await claimOne();
    await claimOne();
    await engine.queue.complete(worker, waiting, { ...retry, delayMs: 60_000 });
    const before = await engine.snapshot();
    await scheduler.sweep();
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('changes nothing if the lease was extended after it was listed', async () => {
    await startRun([{ id: 'a' }]);
    const task = await claimOne(100);
    await delay(120);
    const queue = createRecoveryQueue(engine.schedulerPool);
    const lease = (await queue.expiredLeases(100)).find(({ taskId }) => taskId === task.taskId);
    assert.ok(lease);
    // Only a test can do this: a real heartbeat is refused once the lease has ended.
    await engine.api.database.admin(
      `UPDATE relay.task_runs SET lease_expires_at = now() + interval '10 seconds' WHERE id = $1`,
      [task.taskId],
    );
    const before = await engine.snapshot();
    const recovery = { ...retry, error: { code: 'LEASE_EXPIRED', message: 'x' } } as const;
    assert.equal(await queue.settleExpired(lease, recovery), false);
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('changes nothing if the list is so old that a newer attempt has expired', async () => {
    await startRun([{ id: 'a' }]);
    await claimOne(100);
    await delay(120);
    const queue = createRecoveryQueue(engine.schedulerPool);
    const listed = (await queue.expiredLeases(100)).find(({ tenantId }) => tenantId === tenant.id);
    assert.ok(listed);
    await scheduler.sweep(); // Another scheduler was faster.
    await claimOne(100);
    await delay(120);
    const before = await engine.snapshot();
    const recovery = { ...retry, error: { code: 'LEASE_EXPIRED', message: 'x' } } as const;
    assert.equal(await queue.settleExpired(listed, recovery), false);
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('releases only the retries that are due', async () => {
    const run = await startRun([{ id: 'due' }, { id: 'later' }]);
    for (const task of await engine.claim(worker)) {
      const delayMs = task.nodeId === 'due' ? 0 : 60_000;
      await engine.queue.complete(worker, task, { ...retry, delayMs });
    }
    await scheduler.sweep();
    assert.deepEqual(await engine.states(run), { due: 'READY', later: 'RETRY_WAIT' });
  });

  it('is not filled up by one tenant with many lost attempts', async () => {
    await engine.runs(tenant, [{ id: 'a' }], 25);
    for (let left = 25; left > 0; left -= 10) await engine.claim(worker, Math.min(left, 10), 100);
    const other = await engine.tenant();
    await engine.runs(other, [{ id: 'a' }]);
    await claimOne(100);
    await delay(120);
    const listed = await createRecoveryQueue(engine.schedulerPool).expiredLeases(100);
    const count = (id: string) => listed.filter(({ tenantId }) => tenantId === id).length;
    assert.equal(count(tenant.id), 20);
    assert.equal(count(other.id), 1);
  });

  it('by many schedulers recovers and releases each task once', async () => {
    const runs = await engine.runs(tenant, [{ id: 'a' }], 15);
    const lost = [
      ...(await engine.claim(worker, 10, 100)),
      ...(await engine.claim(worker, 5, 100)),
    ];
    assert.equal(lost.length, 15);
    await delay(120);
    const many = Array.from({ length: 6 }, () => newScheduler());
    await Promise.all(many.map((one) => one.sweep()));
    await scheduler.sweep(); // In case the last recovery came after every release.
    for (const run of runs) {
      assert.deepEqual(await engine.states(run), { a: 'READY' });
      const events = await engine.events(run);
      assert.equal(events.filter((event) => event === 'TASK_RETRY_SCHEDULED a').length, 1);
      assert.equal(events.filter((event) => event === 'TASK_READY a').length, 1);
    }
  });

  it('that races with late results lets exactly one side win', async () => {
    const runs = await engine.runs(tenant, [{ id: 'a' }], 10);
    const tasks = await engine.claim(worker, 10, 300);
    assert.equal(tasks.length, 10);
    // Results are sent around the moment at which the leases end.
    const [results] = await Promise.all([
      Promise.all(
        tasks.map(async (task, index) => {
          await delay(200 + index * 20);
          return engine.succeed(worker, task);
        }),
      ),
      (async () => {
        for (let pass = 0; pass < 25; pass += 1) {
          await scheduler.sweep();
          await delay(10);
        }
      })(),
    ]);
    await scheduler.sweep();
    for (const [index, task] of tasks.entries()) {
      const run = runs.find((id) => id === task.runId) ?? assert.fail();
      const expected = results[index] === 'ACCEPTED' ? 'SUCCEEDED' : 'READY';
      assert.deepEqual(await engine.states(run), { a: expected });
    }
  });

  it('continues with other tenants when one is locked', async () => {
    const other = await engine.tenant();
    const blockedRun = await startRun([{ id: 'a' }, { id: 'b' }]);
    const [otherRun] = await engine.runs(other, [{ id: 'a' }]);
    assert.ok(otherRun);
    for (let count = 0; count < 3; count += 1) await claimOne(100);
    await delay(120);
    await withTransaction(engine.api.pool, async (client) => {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant.id]);
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      await scheduler.sweep();
    });
    assert.deepEqual(await engine.states(otherRun), { a: 'READY' });
    assert.deepEqual(await engine.states(blockedRun), { a: 'RUNNING', b: 'RUNNING' });
    await scheduler.sweep();
    assert.deepEqual(await engine.states(blockedRun), { a: 'READY', b: 'READY' });
  });

  it('keeps the retries of a paused run from being claimed', async () => {
    const run = await startRun([{ id: 'a' }]);
    await engine.queue.complete(worker, await claimOne(), retry);
    const setStatus = (status: string) =>
      engine.api.database.admin('UPDATE relay.workflow_runs SET status = $2 WHERE id = $1', [
        run,
        status,
      ]);
    await setStatus('PAUSED');
    await scheduler.sweep();
    assert.deepEqual(await engine.states(run), { a: 'READY' });
    // Also marked in the row, so that paused work does not fill the index used for claiming.
    const row = await engine.api.database.admin(
      'SELECT claimable FROM relay.task_runs WHERE run_id = $1',
      [run],
    );
    assert.deepEqual(row.rows, [{ claimable: false }]);
    assert.deepEqual(await engine.claim(worker), []);
    await setStatus('RUNNING');
  });
});

describe('reconciliation', () => {
  it('finds nothing in a healthy system, in every tenant', async () => {
    // Earlier tests hid their work with hideOldWork, which is damage that would be reported.
    await engine.api.database.admin(
      `UPDATE relay.task_runs k SET claimable = true FROM relay.workflow_runs r
       WHERE r.id = k.run_id AND r.status <> 'PAUSED' AND k.state = 'READY'`,
    );
    await startRun([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    await engine.queue.complete(worker, await claimOne(), retry);
    await scheduler.reconcile();
    assert.ok(!logs.includes('inconsistent state'), logs);
  });

  it('reports each kind of damage, and repairs none of it', async () => {
    const { database } = engine.api;
    const run = await startRun([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const damage: [string, string, string][] = [
      [
        'RUN_COUNTERS',
        'UPDATE relay.workflow_runs SET ready = 0 WHERE id = $1',
        'UPDATE relay.workflow_runs SET ready = 1 WHERE id = $1',
      ],
      [
        'TENANT_COUNTERS',
        `UPDATE relay.tenant_runtime SET ready_tasks = ready_tasks + 1
         WHERE tenant_id = (SELECT tenant_id FROM relay.workflow_runs WHERE id = $1)`,
        `UPDATE relay.tenant_runtime SET ready_tasks = ready_tasks - 1
         WHERE tenant_id = (SELECT tenant_id FROM relay.workflow_runs WHERE id = $1)`,
      ],
      [
        'PENDING_PARENTS',
        "UPDATE relay.task_runs SET pending_parents = 2 WHERE run_id = $1 AND node_id = 'b'",
        "UPDATE relay.task_runs SET pending_parents = 1 WHERE run_id = $1 AND node_id = 'b'",
      ],
      [
        'RUN_CANNOT_PROGRESS',
        `UPDATE relay.task_runs SET state = 'BLOCKED', pending_parents = 1
         WHERE run_id = $1 AND node_id = 'a'`,
        `UPDATE relay.task_runs SET state = 'READY', pending_parents = 0
         WHERE run_id = $1 AND node_id = 'a'`,
      ],
    ];
    for (const [problem, breakIt, repairIt] of damage) {
      logs = '';
      await database.admin(breakIt, [run]);
      const before = await engine.snapshot();
      await scheduler.reconcile();
      assert.match(logs, new RegExp(`"problem":"${problem}"`), problem);
      assert.deepEqual(await engine.snapshot(), before);
      await database.admin(repairIt, [run]);
    }
  });
});

describe('the scheduler', () => {
  it('runs by itself, and stops when asked', async () => {
    const run = await startRun([{ id: 'a' }]);
    await claimOne(100);
    const own = newScheduler();
    own.start();
    try {
      const deadline = performance.now() + 5_000;
      while ((await engine.states(run))['a'] !== 'READY') {
        assert.ok(performance.now() < deadline);
        await delay(10);
      }
    } finally {
      await own.stop();
    }
  });

  it('cannot read tables, claim tasks or report results', async () => {
    for (const statement of [
      'SELECT 1 FROM relay.task_runs',
      'SELECT 1 FROM relay.tenant_runtime',
      "SELECT relay.claim_tasks(gen_random_uuid(), '{x}', '{1}', 1, 1000)",
    ]) {
      await assert.rejects(
        withTransaction(engine.schedulerPool, (client) => client.query(statement)),
        /permission denied/,
      );
    }
    await assert.rejects(
      withTransaction(engine.pool, (client) => client.query('SELECT relay.expired_leases(1)')),
      /permission denied/,
      'a worker cannot act as a scheduler',
    );
  });
});
