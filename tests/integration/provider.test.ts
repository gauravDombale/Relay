import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { ApplicationError, type DemoProvider } from '@relay/application';
import {
  createDemoProvider,
  createRecoveryQueue,
  createScheduleQueue,
  withTransaction,
} from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { createRegistry } from '@relay/task-sdk';
import { demoHandlers, providerHandlers } from '@relay/worker/handlers';
import { Worker } from '@relay/worker/worker';
import { quiet, TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
let provider: DemoProvider;

before(async () => {
  engine = await TestEngine.start();
  provider = createDemoProvider(engine.pool);
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  tenant = await engine.tenant();
});

const effects = async (reference: string) =>
  (
    await engine.api.database.admin(
      'SELECT id AS receipt, operation, requests FROM demo_provider.effects WHERE reference = $1',
      [reference],
    )
  ).rows;

describe('the demo provider', () => {
  it('notifies once for each key, also when many ask at the same time', async () => {
    const key = randomUUID();
    const answers = await Promise.all(
      Array.from({ length: 20 }, () => provider.notify(key, { to: 'x', text: 'y' })),
    );
    const receipt = answers[0]?.receipt;
    assert.ok(answers.every((answer) => answer.receipt === receipt));
    assert.equal(answers.filter(({ duplicate }) => !duplicate).length, 1);
    assert.deepEqual(await effects(key), [{ receipt, operation: 'NOTIFY', requests: 20 }]);
  });

  it('refuses a key that was used for a different request', async () => {
    const key = randomUUID();
    const { receipt } = await provider.notify(key, { to: 'x' });
    await assert.rejects(provider.notify(key, { to: 'z' }), { code: 'IDEMPOTENCY_MISMATCH' });
    assert.deepEqual(await effects(key), [{ receipt, operation: 'NOTIFY', requests: 1 }]);
  });

  it('charges again for every call, which is why Relay must not repeat one', async () => {
    const reference = randomUUID();
    const first = await provider.charge(reference, { amount: 5 });
    const second = await provider.charge(reference, { amount: 5 });
    assert.notEqual(first.receipt, second.receipt);
    assert.equal((await effects(reference)).length, 2);
  });

  it('is reachable for workers only, and only through its functions', async () => {
    const calls = [
      "SELECT demo_provider.charge('k', '{}')",
      "SELECT demo_provider.notify('k', '{}')",
    ];
    const read = 'SELECT 1 FROM demo_provider.effects';
    for (const [pool, statements] of [
      [engine.pool, [read]],
      [engine.api.pool, [read, ...calls]],
      [engine.schedulerPool, [read, ...calls]],
    ] as const) {
      for (const statement of statements) {
        await assert.rejects(
          withTransaction(pool, (client) => client.query(statement)),
          /permission denied/,
          statement,
        );
      }
    }
    assert.deepEqual(await effects('k'), []);
  });
});

describe('a provider whose answer is lost', () => {
  /** Runs one task against a provider that acts, but whose first answer never arrives. */
  async function runTask(node: Partial<TestNode>, loseFirstAnswer: boolean) {
    let lose = loseFirstAnswer;
    const unreliable = async <T>(answer: Promise<T>): Promise<T> => {
      const value = await answer;
      if (!lose) return value;
      lose = false;
      throw new ApplicationError('TEMPORARILY_UNAVAILABLE', 'The answer was lost');
    };
    const worker = new Worker({
      workerId: randomUUID(),
      queue: engine.queue,
      registry: createRegistry([
        ...demoHandlers,
        ...providerHandlers({
          notify: (...request) => unreliable(provider.notify(...request)),
          charge: (...request) => unreliable(provider.charge(...request)),
        }),
      ]),
      logger: quiet,
      concurrency: 2,
      leaseMs: 30_000,
      heartbeatMs: 10_000,
      pollMs: { min: 10, max: 50 },
      drainMs: 5_000,
    });
    const scheduler = new Scheduler({
      queue: createRecoveryQueue(engine.schedulerPool),
      schedules: createScheduleQueue(engine.schedulerPool),
      logger: quiet,
      sweepMs: 20,
      reconcileMs: 1_000,
      ...engine.retention(),
    });
    const [run] = await engine.runs(tenant, [
      { id: 'a', handlerVersion: 2, retryDelayMs: 10, ...node },
    ]);
    assert.ok(run);
    worker.start();
    scheduler.start();
    try {
      await waitFor('the run to end', async () =>
        ['SUCCEEDED', 'FAILED'].includes(await engine.runStatus(run)) ? true : undefined,
      );
    } finally {
      await Promise.all([worker.stop(), scheduler.stop()]);
    }
    await engine.assertConsistent();
    const task = await engine.api.database.admin(
      `SELECT state, attempt_count AS attempts, error ->> 'code' AS code
       FROM relay.task_runs WHERE run_id = $1`,
      [run],
    );
    return { task: task.rows[0], effects: await effects(`relay:${tenant.id}:${run}:a`) };
  }

  it('is asked again for a notification, which still happens once', async () => {
    const { task, effects: found } = await runTask({ type: 'demo.notify' }, true);
    assert.deepEqual(task, { state: 'SUCCEEDED', attempts: 2, code: null });
    assert.partialDeepStrictEqual(found, [{ operation: 'NOTIFY', requests: 2 }]);
    assert.equal(found.length, 1);
  });

  it('is not asked again for a charge', async () => {
    const { task, effects: found } = await runTask({ type: 'demo.charge' }, true);
    assert.deepEqual(task, { state: 'FAILED', attempts: 1, code: 'REVIEW_REQUIRED' });
    assert.equal(found.length, 1);
  });

  it('is asked again for a charge that certainly did not happen', async () => {
    const node = { type: 'demo.charge', config: { failFirstAttempts: 1 } };
    const { task, effects: found } = await runTask(node, false);
    assert.deepEqual(task, { state: 'SUCCEEDED', attempts: 2, code: null });
    assert.equal(found.length, 1);
  });
});
