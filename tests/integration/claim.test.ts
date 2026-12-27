import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { withTenant, withTransaction } from '@relay/persistence';
import { TestEngine } from '../support/engine.ts';

let engine: TestEngine;
before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
});
afterEach(async () => {
  await engine.assertConsistent();
});

const single = [{ id: 'a' }];

describe('competing claims', () => {
  it('never hand out a task twice, and fill the quota exactly', async () => {
    const tenant = await engine.tenant({ max_active_tasks: 30 });
    await engine.runs(tenant, single, 45);
    const claimed = await Promise.all(
      Array.from({ length: 24 }, () => engine.claim(randomUUID(), 4)),
    );
    const tasks = claimed.flat().map(({ taskId }) => taskId);
    assert.ok(tasks.length <= 30, `${tasks.length} claimed`);
    for (;;) {
      const rest = await engine.claim(randomUUID(), 4);
      if (rest.length === 0) break;
      tasks.push(...rest.map(({ taskId }) => taskId));
    }
    assert.equal(tasks.length, 30);
    assert.equal(new Set(tasks).size, 30);
  });

  it('take no more than the free slots, and at most 10', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, single, 15);
    assert.equal((await engine.claim(randomUUID(), 3)).length, 3);
    assert.equal((await engine.claim(randomUUID(), 100)).length, 10);
    assert.equal((await engine.claim(randomUUID(), 100)).length, 2);
    assert.deepEqual(await engine.claim(randomUUID(), 100), []);
  });
});

describe('a claim', () => {
  it('records the attempt, starts the run and returns a lease within the deadline', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, single);
    assert.ok(run);
    const worker = randomUUID();
    const [task] = await engine.claim(worker, 1, 300_000);
    assert.partialDeepStrictEqual(task, {
      tenantId: tenant.id,
      runId: run,
      nodeId: 'a',
      handlerType: 'demo.extract',
      attempt: 1,
      fence: '1',
      leaseMs: 60_000, // The attempt's own limit is shorter than the lease asked for.
      deadlineMs: 60_000,
    });
    assert.equal(await engine.runStatus(run), 'RUNNING');
    assert.deepEqual(await engine.events(run), ['RUN_CREATED', 'RUN_STARTED', 'TASK_STARTED a']);
    const attempt = await engine.api.database.admin(
      'SELECT worker_id, fence, outcome FROM relay.task_attempts WHERE run_id = $1',
      [run],
    );
    assert.deepEqual(attempt.rows, [{ worker_id: worker, fence: '1', outcome: null }]);
  });

  it('that does not commit leaves the task ready (F3)', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, single);
    const before = await engine.snapshot();
    const crash = new Error('the worker died');
    await assert.rejects(
      withTransaction(engine.pool, async (client) => {
        const claimed = await client.query(
          "SELECT * FROM relay.claim_tasks($1, '{demo.extract}', '{1}', 1, 30000)",
          [randomUUID()],
        );
        assert.equal(claimed.rowCount, 1);
        throw crash;
      }),
      crash,
    );
    assert.deepEqual(await engine.snapshot(), before);
    assert.equal((await engine.claim(randomUUID())).length, 1);
  });

  it('takes only tasks whose handler version the worker has', async () => {
    const mixed = await engine.tenant();
    const other = await engine.tenant();
    await engine.runs(mixed, [{ id: 'a', type: 'demo.charge' }]);
    await engine.runs(other, single);
    const only = (type: string, version: number) =>
      engine.claim(randomUUID(), 10, 30_000, [{ type, version }]);
    assert.deepEqual(await only('demo.charge', 2), []);
    // The first tenant has waited longest, but has nothing for this worker.
    assert.deepEqual(
      (await only('demo.extract', 1)).map(({ tenantId }) => tenantId),
      [other.id],
    );
    assert.equal((await only('demo.charge', 1)).length, 1);
  });

  it('serves the tenant that has waited longest', async () => {
    const tenants = [await engine.tenant(), await engine.tenant(), await engine.tenant()];
    for (const tenant of tenants) await engine.runs(tenant, single, 4);
    const order: string[] = [];
    for (let turn = 0; turn < 6; turn += 1) {
      const [task] = await engine.claim(randomUUID(), 1);
      assert.ok(task);
      order.push(task.tenantId);
    }
    assert.equal(new Set(order.slice(0, 3)).size, 3);
    assert.deepEqual(order.slice(3), order.slice(0, 3));
  });

  it('passes over a tenant that is locked by someone else', async () => {
    const busy = await engine.tenant();
    const free = await engine.tenant();
    await engine.runs(busy, single);
    await engine.runs(free, single);
    await withTenant(engine.api.pool, busy.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      const claimed = await engine.claim(randomUUID());
      assert.deepEqual(
        claimed.map(({ tenantId }) => tenantId),
        [free.id],
      );
    });
  });

  it('refuses arguments that make no sense', async () => {
    for (const [slots, lease] of [
      [0, 30_000],
      [1, 0],
      [1, 3_600_000],
    ] as const) {
      await assert.rejects(engine.claim(randomUUID(), slots, lease), { code: '22023' });
    }
  });
});

describe('database rights', () => {
  it('workers can call engine functions but cannot read any table', async () => {
    for (const table of ['task_runs', 'workflow_runs', 'tenants', 'task_attempts', 'run_events']) {
      await assert.rejects(engine.pool.query(`SELECT 1 FROM relay.${table}`), { code: '42501' });
    }
    for (const call of [
      "relay.append_events(gen_random_uuid(), gen_random_uuid(), '[]', now())",
      'relay.settle_attempt(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)',
    ]) {
      await assert.rejects(engine.pool.query(`SELECT ${call}`), { code: '42501' }, call);
    }
  });

  it('the API cannot claim or complete tasks', async () => {
    for (const call of [
      "relay.claim_tasks(gen_random_uuid(), '{}', '{}', 1, 1000)",
      `relay.complete_task(gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 1, 1, 'FAILED',
         NULL, '{}', NULL)`,
    ]) {
      await assert.rejects(engine.api.pool.query(`SELECT ${call}`), { code: '42501' }, call);
    }
  });
});
