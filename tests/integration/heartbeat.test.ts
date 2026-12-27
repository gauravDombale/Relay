import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask } from '@relay/application';
import { withTransaction } from '@relay/persistence';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
let worker: string;

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  tenant = await engine.tenant();
  worker = randomUUID();
});
afterEach(async () => {
  await engine.assertConsistent();
});

async function claimed(leaseMs = 30_000, node: Partial<TestNode> = {}): Promise<ClaimedTask> {
  await engine.runs(tenant, [{ id: 'a', ...node }]);
  const [task] = await engine.claim(worker, 1, leaseMs);
  return task ?? assert.fail();
}

/** Each of these no longer owns the task, or never did. */
const strangers = (task: ClaimedTask): [string, string, ClaimedTask][] => [
  ['another worker', randomUUID(), task],
  ['an older fence', worker, { ...task, fence: String(BigInt(task.fence) - 1n) }],
  ['a newer fence', worker, { ...task, fence: String(BigInt(task.fence) + 1n) }],
  ['another tenant', worker, { ...task, tenantId: randomUUID() }],
  ['an unknown task', worker, { ...task, taskId: randomUUID() }],
];

async function sleeping(): Promise<number> {
  const found = await engine.api.database.admin(
    "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE wait_event = 'PgSleep'",
  );
  return Number(found.rows[0]?.['count']);
}

/** Locks the selected row for some time. Resolves once the lock is held. */
async function holdLock(select: string, id: string, ms: number) {
  const mark = randomUUID();
  const released = engine.api.database.admin(
    `SELECT pg_sleep($2) FROM (${select} FOR UPDATE) AS held /* ${mark} */`,
    [id, ms / 1_000],
  );
  await waitFor('the lock', async () => {
    const found = await engine.api.database.admin(
      "SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND query LIKE $1",
      [`%${mark}%`],
    );
    return found.rows.length === 1 || undefined;
  });
  return { released };
}

describe('a heartbeat', () => {
  it('extends the lease of the current attempt', async () => {
    const task = await claimed(500);
    const answer = await engine.queue.heartbeat(worker, task, 20_000);
    assert.equal(answer.result, 'EXTENDED');
    assert.ok(Math.abs(answer.leaseMs - 20_000) < 1, `${answer.leaseMs} ms`);
    await delay(600); // Longer than the first lease.
    assert.equal(await engine.succeed(worker, task), 'ACCEPTED');
  });

  it('never extends past the attempt deadline', async () => {
    const task = await claimed(500, { timeoutMs: 2_000 });
    const answer = await engine.queue.heartbeat(worker, task, 20_000);
    assert.equal(answer.result, 'EXTENDED');
    assert.ok(answer.leaseMs > 0 && answer.leaseMs <= 2_000, `${answer.leaseMs} ms`);
  });

  it('changes nothing for anyone who does not own the attempt', async () => {
    const task = await claimed();
    const before = await engine.snapshot();
    for (const [name, id, stolen] of strangers(task)) {
      const answer = await engine.queue.heartbeat(id, stolen, 20_000);
      assert.equal(answer.result, 'LOST', name);
    }
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('cannot revive a lease that has ended', async () => {
    const task = await claimed(100);
    await delay(150);
    const before = await engine.snapshot();
    assert.equal((await engine.queue.heartbeat(worker, task, 20_000)).result, 'LOST');
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('is refused after the task has finished', async () => {
    const task = await claimed();
    await engine.succeed(worker, task);
    assert.equal((await engine.queue.heartbeat(worker, task, 20_000)).result, 'LOST');
  });

  it('checks the time after waiting for the row, not before', async () => {
    const task = await claimed(300);
    const held = await holdLock('SELECT 1 FROM relay.task_runs WHERE id = $1', task.taskId, 400);
    const answer = await engine.queue.heartbeat(worker, task, 20_000);
    assert.equal(answer.result, 'LOST'); // The lease ended while the heartbeat waited.
    await held.released;
  });

  it('does not wait for the tenant or the run', async () => {
    const task = await claimed();
    const held = await Promise.all([
      holdLock('SELECT 1 FROM relay.tenant_runtime WHERE tenant_id = $1', tenant.id, 1_500),
      holdLock('SELECT 1 FROM relay.workflow_runs WHERE id = $1', task.runId, 1_500),
    ]);
    const answer = await engine.queue.heartbeat(worker, task, 20_000);
    assert.equal(answer.result, 'EXTENDED');
    assert.equal(await sleeping(), 2, 'both locks are still held');
    await Promise.all(held.map(({ released }) => released));
  });

  it('reports a requested cancel, and leaves time to end the attempt', async () => {
    const task = await claimed(500);
    const { database } = engine.api;
    const setStatus = (status: string) =>
      database.admin('UPDATE relay.workflow_runs SET status = $2 WHERE id = $1', [
        task.runId,
        status,
      ]);
    await setStatus('CANCELLING');
    const answer = await engine.queue.heartbeat(worker, task, 20_000);
    assert.equal(answer.result, 'CANCEL_REQUESTED');
    assert.ok(answer.leaseMs > 19_000);
    await setStatus('RUNNING');
  });
});

describe('loading the input', () => {
  it('returns the node settings, the run input and only the referenced outputs', async () => {
    const reference = { $ref: { from: 'node', node: 'used', path: ['from'] } };
    const [run] = await engine.runs(
      tenant,
      [
        { id: 'used' },
        { id: 'unused' },
        {
          id: 'join',
          dependsOn: ['used', 'unused'],
          input: { value: reference },
          config: { durationMs: 5 },
          maxAttempts: 2,
        },
      ],
      1,
      { url: 'x' },
    );
    assert.ok(run);
    for (const task of await engine.claim(worker)) await engine.succeed(worker, task);
    const [join] = await engine.claim(worker);
    assert.ok(join);
    const loaded = await engine.queue.loadInput(worker, join);
    assert.partialDeepStrictEqual(loaded, {
      config: { durationMs: 5 },
      input: { value: reference },
      retry: { maxAttempts: 2 },
      runInput: { url: 'x' },
      tooLarge: false,
    });
    assert.deepEqual(loaded?.outputs, { used: { from: 'used' } });
  });

  it('returns nothing to anyone who does not own the attempt', async () => {
    const task = await claimed();
    for (const [name, id, stolen] of strangers(task)) {
      assert.equal(await engine.queue.loadInput(id, stolen), undefined, name);
    }
    assert.ok(await engine.queue.loadInput(worker, task));
  });

  it('returns nothing after the lease has ended', async () => {
    const task = await claimed(100);
    await delay(150);
    assert.equal(await engine.queue.loadInput(worker, task), undefined);
  });
});

describe('the worker role', () => {
  it('cannot read the tables behind these functions', async () => {
    for (const table of ['task_runs', 'workflow_runs', 'workflow_versions', 'task_attempts']) {
      await assert.rejects(
        withTransaction(engine.pool, (client) => client.query(`SELECT 1 FROM relay.${table}`)),
        /permission denied/,
        table,
      );
    }
  });
});
