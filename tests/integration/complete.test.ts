import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Completion } from '@relay/application';
import { withTenant } from '@relay/persistence';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

const worker = randomUUID();
const diamond: TestNode[] = [
  { id: 'fetch' },
  { id: 'extract', dependsOn: ['fetch'] },
  { id: 'classify', dependsOn: ['fetch'] },
  { id: 'notify', dependsOn: ['extract', 'classify'] },
];
let engine: TestEngine;
let tenant: TestTenant;

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  tenant = await engine.tenant();
});
afterEach(async () => {
  await engine.assertConsistent();
});

async function start(nodes: readonly TestNode[]): Promise<string> {
  const [run] = await engine.runs(tenant, nodes);
  return run ?? assert.fail();
}
async function claimOne(leaseMs?: number): Promise<ClaimedTask> {
  const [task] = await engine.claim(worker, 1, leaseMs);
  return task ?? assert.fail('nothing to claim');
}
const retry: Completion = {
  next: 'RETRY_WAIT',
  delayMs: 0,
  error: { code: 'TRANSIENT', message: 'try again' },
};
/** Stands in for the scheduler, which promotes retries from slice 3.5. */
const promote = (run: string) =>
  engine.api.database.admin(
    `WITH due AS (UPDATE relay.task_runs SET state = 'READY'
       WHERE run_id = $1 AND state = 'RETRY_WAIT' RETURNING tenant_id),
     runs AS (UPDATE relay.workflow_runs SET ready = ready + (SELECT count(*) FROM due)
       WHERE id = $1)
     UPDATE relay.tenant_runtime SET ready_tasks = ready_tasks + (SELECT count(*) FROM due)
     WHERE tenant_id IN (SELECT tenant_id FROM due)`,
    [run],
  );

describe('fan-out and fan-in', () => {
  it('runs the demo workflow in order and finishes the run', async () => {
    const run = await start(diamond);
    const first = await engine.claim(worker);
    assert.deepEqual(
      first.map(({ nodeId }) => nodeId),
      ['fetch'],
    );
    assert.ok(first[0]);
    assert.equal(await engine.succeed(worker, first[0]), 'ACCEPTED');
    const second = await engine.claim(worker);
    assert.deepEqual(second.map(({ nodeId }) => nodeId).sort(), ['classify', 'extract']);
    assert.ok(second[0] && second[1]);
    await engine.succeed(worker, second[0]);
    assert.deepEqual(await engine.claim(worker), []); // One parent is not enough.
    await engine.succeed(worker, second[1]);
    await engine.succeed(worker, await claimOne());
    assert.equal(await engine.runStatus(run), 'SUCCEEDED');
    const events = await engine.events(run);
    assert.deepEqual(events.slice(0, 6), [
      'RUN_CREATED',
      'RUN_STARTED',
      'TASK_STARTED fetch',
      'TASK_SUCCEEDED fetch',
      'TASK_READY extract',
      'TASK_READY classify',
    ]);
    assert.deepEqual(events.slice(-3), [
      'TASK_STARTED notify',
      'TASK_SUCCEEDED notify',
      'RUN_SUCCEEDED',
    ]);
  });

  it('readies a child exactly once when both parents finish together (F8)', async () => {
    const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'join', dependsOn: ['a', 'b'] }];
    const runs = await engine.runs(tenant, nodes, 15);
    const parents: ClaimedTask[] = [];
    for (let batch = 0; batch < 3; batch += 1) parents.push(...(await engine.claim(worker)));
    assert.equal(parents.length, 30);
    const results = await Promise.all(parents.map((task) => engine.succeed(worker, task)));
    assert.deepEqual(new Set(results), new Set(['ACCEPTED']));
    for (const run of runs) {
      assert.equal((await engine.states(run))['join'], 'READY');
      const ready = (await engine.events(run)).filter((event) => event === 'TASK_READY join');
      assert.equal(ready.length, 1);
    }
  });
});

describe('failures', () => {
  it('skip everything below, while other branches continue', async () => {
    const run = await start([
      { id: 'bad' },
      { id: 'good' },
      { id: 'child', dependsOn: ['bad'] },
      { id: 'both', dependsOn: ['child', 'good'] },
      { id: 'after-good', dependsOn: ['good'] },
    ]);
    const tasks = await engine.claim(worker);
    const byNode = (id: string) => tasks.find(({ nodeId }) => nodeId === id) ?? assert.fail(id);
    await engine.fail(worker, byNode('bad'));
    assert.equal(await engine.runStatus(run), 'RUNNING');
    await engine.succeed(worker, byNode('good'));
    await engine.succeed(worker, await claimOne());
    assert.deepEqual(await engine.states(run), {
      bad: 'FAILED',
      good: 'SUCCEEDED',
      child: 'SKIPPED',
      both: 'SKIPPED',
      'after-good': 'SUCCEEDED',
    });
    assert.equal(await engine.runStatus(run), 'FAILED');
  });

  it('retry up to the limit, each time with a new fence', async () => {
    const run = await start([
      { id: 'a', maxAttempts: 3 },
      { id: 'b', dependsOn: ['a'] },
    ]);
    for (const attempt of [1, 2, 3]) {
      const task = await claimOne();
      assert.deepEqual([task.attempt, task.fence], [attempt, String(attempt)]);
      assert.equal(await engine.queue.complete(worker, task, retry), 'ACCEPTED');
      const { a } = await engine.states(run);
      assert.equal(a, attempt < 3 ? 'RETRY_WAIT' : 'FAILED');
      await engine.assertConsistent();
      if (attempt < 3) await promote(run);
    }
    assert.deepEqual(await engine.states(run), { a: 'FAILED', b: 'SKIPPED' });
  });

  it('never repeat an uncertain NON_IDEMPOTENT effect, whatever the worker asks', async () => {
    const run = await start([{ id: 'pay', type: 'demo.charge' }]);
    await engine.queue.complete(worker, await claimOne(), {
      ...retry,
      error: { code: 'TRANSIENT', message: 'try again', effectNotPerformed: true },
    });
    assert.deepEqual(await engine.states(run), { pay: 'RETRY_WAIT' });
    await promote(run);
    await engine.queue.complete(worker, await claimOne(), retry);
    assert.deepEqual(await engine.states(run), { pay: 'FAILED' });
    const task = await engine.api.database.admin(
      "SELECT error ->> 'code' AS code FROM relay.task_runs WHERE run_id = $1",
      [run],
    );
    assert.deepEqual(task.rows, [{ code: 'REVIEW_REQUIRED' }]);
  });
});

describe('results that must change nothing', () => {
  async function assertUnchanged(expected: string, act: () => Promise<string>): Promise<void> {
    const before = await engine.snapshot();
    assert.equal(await act(), expected);
    assert.deepEqual(await engine.snapshot(), before);
  }

  it('a repeated completion is acknowledged, not applied again (F7)', async () => {
    await start(diamond);
    const task = await claimOne();
    await engine.succeed(worker, task);
    await assertUnchanged('ALREADY_RECORDED', () => engine.succeed(worker, task));
    await assertUnchanged('ALREADY_RECORDED', () => engine.fail(worker, task));
  });

  it('results with a wrong fence, attempt, worker, tenant or task are stale', async () => {
    await start(diamond);
    const task = await claimOne();
    const other = await engine.tenant();
    const wrong: [string, ClaimedTask][] = [
      [worker, { ...task, fence: '2' }],
      [worker, { ...task, attempt: 2 }],
      [randomUUID(), task],
      [worker, { ...task, tenantId: other.id }],
      [worker, { ...task, taskId: randomUUID() }],
    ];
    for (const [who, claimed] of wrong) {
      await assertUnchanged('STALE', () => engine.succeed(who, claimed));
    }
    assert.equal(await engine.succeed(worker, task), 'ACCEPTED');
  });

  it('a result after the lease ended is stale, even if nobody has reclaimed the task', async () => {
    await start(diamond);
    const task = await claimOne(100);
    await delay(150);
    await assertUnchanged('STALE', () => engine.succeed(worker, task));
  });

  it('a lease that ends while waiting for the lock counts as ended', async () => {
    await start(diamond);
    const task = await claimOne(200);
    let pending: Promise<string> | undefined;
    const before = await engine.snapshot();
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      pending = engine.succeed(worker, task); // Sent in time, but the lock comes too late.
      await delay(300);
    });
    assert.equal(await pending, 'STALE');
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('output above 256 KiB is refused by the database', async () => {
    await start(diamond);
    const task = await claimOne();
    const output = { text: 'x'.repeat(262_145) };
    await assert.rejects(engine.queue.complete(worker, task, { next: 'SUCCEEDED', output }), {
      code: '22023',
    });
  });
});

describe('random graphs with random failures and many workers', () => {
  /** A small seeded generator, so that a failure can be repeated. */
  function generator(seed: number): () => number {
    let state = seed;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }

  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`always end in the state the graph demands (seed ${seed})`, async () => {
      const random = generator(seed);
      const nodes = Array.from({ length: 14 }, (_, index) => ({
        id: `n${index}`,
        dependsOn: Array.from({ length: index }, (_, parent) => `n${parent}`).filter(
          () => random() < 0.25,
        ),
      }));
      const failing = new Set(nodes.filter(() => random() < 0.15).map(({ id }) => id));
      const expected: Record<string, string> = {};
      for (const { id, dependsOn } of nodes) {
        const blocked = dependsOn.some((parent) => expected[parent] !== 'SUCCEEDED');
        expected[id] = blocked ? 'SKIPPED' : failing.has(id) ? 'FAILED' : 'SUCCEEDED';
      }
      const runs = await engine.runs(tenant, nodes, 4);

      const finished = async (): Promise<boolean> => {
        const statuses = await Promise.all(runs.map((run) => engine.runStatus(run)));
        return statuses.every((status) => status !== 'QUEUED' && status !== 'RUNNING');
      };
      const deadline = performance.now() + 20_000;
      const work = async (id: string): Promise<void> => {
        for (;;) {
          const tasks = await engine.claim(id, 3);
          for (const task of tasks) {
            const result = failing.has(task.nodeId)
              ? await engine.fail(id, task)
              : await engine.succeed(id, task);
            assert.equal(result, 'ACCEPTED');
          }
          if (tasks.length > 0) continue;
          if (await finished()) return;
          assert.ok(performance.now() < deadline, 'the runs did not finish');
          await delay(5);
        }
      };
      await Promise.all(Array.from({ length: 6 }, () => work(randomUUID())));
      const status = Object.values(expected).includes('FAILED') ? 'FAILED' : 'SUCCEEDED';
      for (const run of runs) {
        assert.deepEqual(await engine.states(run), expected);
        assert.equal(await engine.runStatus(run), status);
      }
    });
  }
});
