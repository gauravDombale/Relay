import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ApplicationError, type WorkQueue } from '@relay/application';
import { createRecoveryQueue, createScheduleQueue } from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { TaskError, type HandlerRegistry, type TaskHandler } from '@relay/task-sdk';
import { createLogger } from '@relay/telemetry';
import { Worker, type WorkerOptions } from '@relay/worker/worker';
import { createRegistry } from '@relay/task-sdk';
import { demoHandlers } from '@relay/worker/handlers';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
let workers: Worker[] = [];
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
  await Promise.all(workers.map((worker) => worker.stop()));
  workers = [];
  await engine.assertConsistent();
});

/** Every demo type runs the given handler. */
const always = (handle: TaskHandler): HandlerRegistry => ({
  supported: demoHandlers.map(({ type, version }) => ({ type, version })),
  find: () => handle,
});

function startWorker(options: Partial<WorkerOptions> = {}): Worker {
  const worker = new Worker({
    workerId: randomUUID(),
    queue: engine.queue,
    registry: createRegistry(demoHandlers),
    logger,
    concurrency: 5,
    leaseMs: 30_000,
    heartbeatMs: 10_000,
    pollMs: { min: 10, max: 50 },
    drainMs: 5_000,
    ...options,
  });
  workers.push(worker);
  worker.start();
  return worker;
}
async function startRun(nodes: readonly TestNode[], input: object = {}): Promise<string> {
  const [run] = await engine.runs(tenant, nodes, 1, input);
  return run ?? assert.fail();
}
const finished = (run: string) =>
  waitFor('the run to finish', async () => {
    const status = await engine.runStatus(run);
    return status === 'SUCCEEDED' || status === 'FAILED' ? status : undefined;
  });
const taskOf = async (run: string) => {
  const task = await engine.api.database.admin(
    `SELECT state, attempt_count, output, error FROM relay.task_runs
     WHERE run_id = $1 ORDER BY node_index LIMIT 1`,
    [run],
  );
  return task.rows[0] ?? assert.fail();
};
const from = (node: string, ...path: string[]) => ({ $ref: { from: 'node', node, path } });

describe('running a workflow', () => {
  it('two workers finish the demo workflow and pass data between tasks', async () => {
    startWorker();
    startWorker();
    const run = await startRun(
      [
        {
          id: 'fetch',
          type: 'demo.fetch',
          input: { url: { $ref: { from: 'run', path: ['url'] } } },
        },
        { id: 'extract', dependsOn: ['fetch'], input: { body: from('fetch', 'body') } },
        {
          id: 'classify',
          type: 'demo.classify',
          dependsOn: ['fetch'],
          input: { body: from('fetch', 'body') },
        },
        {
          id: 'notify',
          type: 'demo.notify',
          dependsOn: ['extract', 'classify'],
          input: { words: from('extract', 'words'), origin: from('fetch', 'body') },
        },
      ],
      { url: 'https://example.test' },
    );
    assert.equal(await finished(run), 'SUCCEEDED');
    const outputs = await engine.api.database.admin(
      'SELECT node_id, output FROM relay.task_runs WHERE run_id = $1 ORDER BY node_index',
      [run],
    );
    assert.deepEqual(outputs.rows, [
      { node_id: 'fetch', output: { body: 'Contents of https://example.test' } },
      { node_id: 'extract', output: { words: 3 } },
      { node_id: 'classify', output: { label: 'short' } },
      { node_id: 'notify', output: { deliveredAs: `relay:${tenant.id}:${run}:notify` } },
    ]);
  });

  it('never runs more tasks at once than it has slots', async () => {
    let running = 0;
    let most = 0;
    const handle: TaskHandler = async () => {
      running += 1;
      most = Math.max(most, running);
      await delay(20);
      running -= 1;
      return {};
    };
    const runs = await engine.runs(tenant, [{ id: 'a' }], 12);
    startWorker({ concurrency: 3, registry: always(handle) });
    for (const run of runs) assert.equal(await finished(run), 'SUCCEEDED');
    assert.equal(most, 3);
  });
});

describe('the lease', () => {
  it('is extended while a task runs longer than one lease', async () => {
    const handle: TaskHandler = async (_input, { signal }) => {
      await delay(1_200, undefined, { signal });
      return {};
    };
    startWorker({ registry: always(handle), leaseMs: 500, heartbeatMs: 100 });
    const run = await startRun([{ id: 'a' }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    assert.equal((await taskOf(run))['attempt_count'], 1);
  });

  it('survives a claim whose answer is slow', async () => {
    const queue: WorkQueue = {
      ...engine.queue,
      claim: async (request) => {
        const tasks = await engine.queue.claim(request);
        if (tasks.length > 0) await delay(500); // Uses up half of the lease.
        return tasks;
      },
    };
    const handle: TaskHandler = async (_input, { signal }) => {
      await delay(1_000, undefined, { signal });
      return {};
    };
    startWorker({ queue, registry: always(handle), leaseMs: 1_000, heartbeatMs: 500 });
    const run = await startRun([{ id: 'a' }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    assert.equal((await taskOf(run))['attempt_count'], 1);
  });

  it('survives two failed heartbeats in a row', async () => {
    let failures = 2;
    const queue: WorkQueue = {
      ...engine.queue,
      heartbeat: (...args) => {
        failures -= 1;
        return failures >= 0
          ? Promise.reject(new ApplicationError('TEMPORARILY_UNAVAILABLE', 'down'))
          : engine.queue.heartbeat(...args);
      },
    };
    const handle: TaskHandler = async (_input, { signal }) => {
      await delay(1_800, undefined, { signal });
      return {};
    };
    startWorker({ queue, registry: always(handle), leaseMs: 1_200, heartbeatMs: 400 });
    const run = await startRun([{ id: 'a' }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    assert.equal((await taskOf(run))['attempt_count'], 1);
  });

  it('ends at the attempt deadline, however often it is extended', async () => {
    let stoppedAfter = 0;
    const handle: TaskHandler = async (_input, { signal }) => {
      const startedAt = performance.now();
      await delay(10_000, undefined, { signal }).catch(() => undefined);
      stoppedAfter = performance.now() - startedAt;
      return {};
    };
    startWorker({ registry: always(handle), leaseMs: 500, heartbeatMs: 100 });
    const run = await startRun([{ id: 'a', timeoutMs: 800 }]);
    await waitFor('the handler to stop', () => Promise.resolve(stoppedAfter || undefined));
    assert.ok(stoppedAfter > 400 && stoppedAfter < 1_200, `${stoppedAfter} ms`);
    await waitFor('the attempt to be abandoned', () =>
      Promise.resolve(logs.includes('attempt abandoned') || undefined),
    );
    assert.equal((await taskOf(run))['state'], 'RUNNING'); // Until the scheduler recovers it.
  });

  it('stops the handler and discards its result when the database is lost (F10)', async () => {
    const lost = () =>
      Promise.reject(new ApplicationError('TEMPORARILY_UNAVAILABLE', 'no connection'));
    let completions = 0;
    const queue: WorkQueue = {
      ...engine.queue,
      heartbeat: lost,
      complete: () => {
        completions += 1;
        return lost();
      },
    };
    let aborted = false;
    const handle: TaskHandler = async (_input, { signal }) => {
      await delay(5_000, undefined, { signal }).catch(() => {
        aborted = true;
      });
      return { late: true };
    };
    const worker = startWorker({ queue, registry: always(handle), leaseMs: 500, heartbeatMs: 100 });
    const run = await startRun([{ id: 'a' }]);
    await waitFor('the handler to be stopped', () => Promise.resolve(aborted || undefined));
    await worker.stop();
    assert.equal(completions, 0);
    assert.partialDeepStrictEqual(await taskOf(run), { state: 'RUNNING', output: null });
  });

  it('a worker that lost its task discards the result (F6)', async () => {
    let release: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    const handle: TaskHandler = async () => {
      await stalled; // Ignores its signal, as a frozen process would.
      return { from: 'old worker' };
    };
    // Its heartbeats seem to work, so only the database can notice that it is too late.
    const queue: WorkQueue = {
      ...engine.queue,
      heartbeat: () => Promise.resolve({ result: 'EXTENDED', leaseMs: 60_000 }),
    };
    const worker = startWorker({ queue, registry: always(handle), leaseMs: 500, heartbeatMs: 100 });
    const run = await startRun([{ id: 'a' }]);
    await waitFor(
      'the claim',
      async () => (await engine.runStatus(run)) === 'RUNNING' || undefined,
    );
    await delay(600);
    const before = await engine.snapshot();
    release?.();
    await worker.stop();
    assert.match(logs, /"result":"STALE"/);
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('keeps reporting a result until the database answers (F7)', async () => {
    let calls = 0;
    const queue: WorkQueue = {
      ...engine.queue,
      complete: async (...args) => {
        calls += 1;
        const result = await engine.queue.complete(...args);
        // Committed, but the first two answers are lost on the way back.
        if (calls < 3) throw new ApplicationError('TEMPORARILY_UNAVAILABLE', 'answer lost');
        return result;
      },
    };
    startWorker({ queue });
    const run = await startRun([{ id: 'a' }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    await waitFor('the last answer', () => Promise.resolve(calls === 3 || undefined));
    await waitFor('the log', () =>
      Promise.resolve(logs.includes('"result":"ALREADY_RECORDED"') || undefined),
    );
  });
});

describe('failures', () => {
  const failsWith = async (
    handle: TaskHandler,
    node: Partial<TestNode> = {},
  ): Promise<Record<string, unknown>> => {
    startWorker({ registry: always(handle) });
    const run = await startRun([{ id: 'a', maxAttempts: 1, ...node }]);
    await finished(run);
    return taskOf(run);
  };

  it('store the code and message that the handler chose, without secrets', async () => {
    const task = await failsWith(() =>
      Promise.reject(new TaskError('AUTH', 'refused\0 https://user:canary-91@example.test/')),
    );
    assert.deepEqual(task['error'], {
      code: 'AUTH',
      message: 'refused https://[REDACTED]@example.test/',
    });
  });

  it('can be stored when the message is cut in the middle of a character', async () => {
    const message = `${'x'.repeat(999)}\u{1f600} and more`;
    const task = await failsWith(() => Promise.reject(new TaskError('PERMANENT', message)));
    assert.deepEqual(task['error'], { code: 'PERMANENT', message: `${'x'.repeat(999)}\ufffd` });
  });

  it('do not store the text of an unexpected error', async () => {
    const task = await failsWith(() => Promise.reject(new Error('canary-92')));
    assert.deepEqual(task['error'], {
      code: 'TRANSIENT',
      message: 'The handler failed unexpectedly',
    });
  });

  it('cover results that cannot be stored', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const cases: [unknown, string][] = [
      [undefined, 'PERMANENT'],
      [[1], 'PERMANENT'],
      [{ when: new Map(), bad: () => 1 }, 'PERMANENT'],
      [cyclic, 'PERMANENT'],
      [{ text: 'x'.repeat(262_144) }, 'OUTPUT_TOO_LARGE'],
    ];
    for (const [output, code] of cases) {
      const task = await failsWith(() => Promise.resolve(output as Record<string, unknown>));
      assert.partialDeepStrictEqual(task, { state: 'FAILED', error: { code } });
      await Promise.all(workers.map((worker) => worker.stop()));
    }
  });

  it('cover input that is missing or too large, without calling the handler', async () => {
    let called = 0;
    const big: TaskHandler = (_input, { nodeId }) => {
      if (nodeId === 'join') called += 1;
      return Promise.resolve({ text: 'x'.repeat(200_000) });
    };
    startWorker({ registry: always(big) });
    const parents = Array.from({ length: 2 }, (_, index) => `p${index}`);
    const run = await startRun([
      ...parents.map((id) => ({ id })),
      {
        id: 'join',
        dependsOn: parents,
        input: Object.fromEntries(parents.map((id) => [id, from(id, 'text')])),
      },
      { id: 'missing', dependsOn: ['p0'], input: { x: from('p0', 'nothing') } },
    ]);
    assert.equal(await finished(run), 'FAILED');
    const errors = await engine.api.database.admin(
      `SELECT node_id, error ->> 'code' AS code, attempt_count,
         error -> 'effectNotPerformed' AS harmless FROM relay.task_runs
       WHERE run_id = $1 AND state = 'FAILED' ORDER BY node_id`,
      [run],
    );
    assert.deepEqual(errors.rows, [
      { node_id: 'join', code: 'INPUT_TOO_LARGE', attempt_count: 1, harmless: true },
      { node_id: 'missing', code: 'INPUT_REF_MISSING', attempt_count: 1, harmless: true },
    ]);
    assert.equal(called, 0);
  });

  it('keep the outputs of many parents out of memory when they exceed 4 MiB', async () => {
    startWorker({
      registry: always(() => Promise.resolve({ text: 'x'.repeat(250_000) })),
      concurrency: 10,
    });
    const parents = Array.from({ length: 18 }, (_, index) => `p${index}`);
    const input = Object.fromEntries(parents.map((id) => [id, from(id, 'missing')]));
    const run = await startRun([
      ...parents.map((id) => ({ id })),
      { id: 'join', dependsOn: parents, input },
    ]);
    assert.equal(await finished(run), 'FAILED');
    const join = await engine.api.database.admin(
      "SELECT error ->> 'code' AS code FROM relay.task_runs WHERE run_id = $1 AND node_id = 'join'",
      [run],
    );
    assert.deepEqual(join.rows, [{ code: 'INPUT_TOO_LARGE' }]);
  });
});

describe('retries', () => {
  it('end when the attempts are used up, and other branches continue (F12)', async () => {
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => (release = resolve));
    const handle: TaskHandler = async (_input, { nodeId }) => {
      if (nodeId.startsWith('bad')) throw new TaskError('TRANSIENT', 'still down');
      if (nodeId === 'good') await released;
      return {};
    };
    const scheduler = new Scheduler({
      queue: createRecoveryQueue(engine.schedulerPool),
      schedules: createScheduleQueue(engine.schedulerPool),
      logger,
      sweepMs: 20,
      reconcileMs: 1_000,
      ...engine.retention(),
    });
    const run = await startRun([
      { id: 'bad-1', retryDelayMs: 10 },
      { id: 'bad-2', retryDelayMs: 10, maxAttempts: 2 },
      { id: 'good' },
      { id: 'join', dependsOn: ['bad-1', 'bad-2'] },
      { id: 'last', dependsOn: ['join', 'good'] },
      { id: 'after-good', dependsOn: ['good'] },
    ]);
    startWorker({ registry: always(handle) });
    scheduler.start();
    try {
      const failed = { 'bad-1': 'FAILED', 'bad-2': 'FAILED', join: 'SKIPPED', last: 'SKIPPED' };
      await waitFor('both tasks to use up their attempts', async () => {
        const states = await engine.states(run);
        return (states['bad-1'] === 'FAILED' && states['bad-2'] === 'FAILED') || undefined;
      });
      // The other branch is certainly still running, because this test holds it back.
      assert.deepEqual(await engine.states(run), {
        ...failed,
        good: 'RUNNING',
        'after-good': 'BLOCKED',
      });
      assert.equal(await engine.runStatus(run), 'RUNNING');
      release();
      assert.equal(await finished(run), 'FAILED');
      assert.deepEqual(await engine.states(run), {
        ...failed,
        good: 'SUCCEEDED',
        'after-good': 'SUCCEEDED',
      });
    } finally {
      release();
      await scheduler.stop();
    }
    const attempts = await engine.api.database.admin(
      `SELECT k.node_id AS node, a.attempt_no AS attempt, a.outcome, a.error ->> 'code' AS code
       FROM relay.task_attempts a JOIN relay.task_runs k ON k.id = a.task_id
       WHERE a.run_id = $1 AND k.node_id LIKE 'bad%' ORDER BY 1, 2`,
      [run],
    );
    const failure = { outcome: 'FAILED', code: 'TRANSIENT' };
    assert.deepEqual(attempts.rows, [
      { node: 'bad-1', attempt: 1, ...failure },
      { node: 'bad-1', attempt: 2, ...failure },
      { node: 'bad-1', attempt: 3, ...failure },
      { node: 'bad-2', attempt: 1, ...failure },
      { node: 'bad-2', attempt: 2, ...failure },
    ]);
  });

  it('follow the kind of failure, and wait as long as the provider asks', async () => {
    const errors: Record<string, Error> = {
      transient: new TaskError('TRANSIENT', 'x'),
      unexpected: new Error('x'),
      'asks-less': new TaskError('RATE_LIMITED', 'x', { retryAfterMs: 1_000 }),
      'asks-more': new TaskError('RATE_LIMITED', 'x', { retryAfterMs: 420_000 }),
      'asks-too-much': new TaskError('RATE_LIMITED', 'x', { retryAfterMs: 86_400_000 }),
      'asks-nonsense': new TaskError('RATE_LIMITED', 'x', { retryAfterMs: Number.NaN }),
      permanent: new TaskError('PERMANENT', 'x', { retryAfterMs: 1_000 }),
      auth: new TaskError('AUTH', 'x'),
      validation: new TaskError('VALIDATION', 'x'),
    };
    startWorker({
      registry: always((_input, { nodeId }) => Promise.reject(errors[nodeId] ?? assert.fail())),
      random: () => 0.5,
    });
    // Long delays, so that no later test finds these retries due.
    const run = await startRun(Object.keys(errors).map((id) => ({ id, retryDelayMs: 600_000 })));
    const settled = await waitFor('every task to fail once', async () => {
      const tasks = await engine.api.database.admin(
        `SELECT k.node_id AS node, k.state, a.attempt_no AS attempt,
           CASE WHEN k.state = 'RETRY_WAIT' THEN
             (extract(epoch FROM k.available_at - a.finished_at) * 1000)::integer END AS wait
         FROM relay.task_runs k JOIN relay.task_attempts a ON a.task_id = k.id
         WHERE k.run_id = $1 AND a.finished_at IS NOT NULL ORDER BY k.node_index`,
        [run],
      );
      return tasks.rows.length === Object.keys(errors).length ? tasks.rows : undefined;
    });
    const waits = (node: string, wait: number) => ({ node, state: 'RETRY_WAIT', attempt: 1, wait });
    const fails = (node: string) => ({ node, state: 'FAILED', attempt: 1, wait: null });
    assert.deepEqual(settled, [
      waits('transient', 300_000),
      waits('unexpected', 300_000),
      waits('asks-less', 300_000),
      waits('asks-more', 420_000),
      waits('asks-too-much', 900_000),
      waits('asks-nonsense', 300_000),
      fails('permanent'),
      fails('auth'),
      fails('validation'),
    ]);
  });
});

describe('stopping', () => {
  it('finishes running tasks and claims no more', async () => {
    let started = 0;
    const handle: TaskHandler = async () => {
      started += 1;
      await delay(300);
      return {};
    };
    const [first, second] = await engine.runs(tenant, [{ id: 'a' }], 2);
    assert.ok(first && second);
    const worker = startWorker({ concurrency: 1, registry: always(handle) });
    await waitFor('the first task', () => Promise.resolve(started === 1 || undefined));
    await worker.stop();
    assert.equal(started, 1);
    const statuses = [await engine.runStatus(first), await engine.runStatus(second)];
    assert.deepEqual(statuses.sort(), ['QUEUED', 'SUCCEEDED']);
  });

  it('abandons tasks after the drain time, and leaves them to be recovered (F19)', async () => {
    let started = false;
    const handle: TaskHandler = async (_input, { signal }) => {
      started = true;
      await delay(60_000, undefined, { signal });
      return {};
    };
    const run = await startRun([{ id: 'a' }]);
    // Every slot is busy, which must not delay the drain timer.
    const worker = startWorker({ concurrency: 1, registry: always(handle), drainMs: 200 });
    await waitFor('the task', () => Promise.resolve(started || undefined));
    const stoppingAt = performance.now();
    await worker.stop();
    assert.ok(performance.now() - stoppingAt < 2_000);
    assert.partialDeepStrictEqual(await taskOf(run), { state: 'RUNNING', error: null });
  });

  it('records a success that comes just after the drain time', async () => {
    let started = false;
    const handle: TaskHandler = async (_input, { signal }) => {
      started = true;
      await delay(60_000, undefined, { signal }).catch(() => undefined);
      return { charged: true };
    };
    const run = await startRun([{ id: 'a' }]);
    const worker = startWorker({ registry: always(handle), drainMs: 50 });
    await waitFor('the task', () => Promise.resolve(started || undefined));
    await worker.stop();
    assert.partialDeepStrictEqual(await taskOf(run), {
      state: 'SUCCEEDED',
      output: { charged: true },
    });
  });

  it('keeps polling after the database comes back', async () => {
    let failures = 3;
    const queue: WorkQueue = {
      ...engine.queue,
      claim: (request) => {
        failures -= 1;
        return failures >= 0
          ? Promise.reject(new ApplicationError('TEMPORARILY_UNAVAILABLE', 'down'))
          : engine.queue.claim(request);
      },
    };
    startWorker({ queue });
    assert.equal(await finished(await startRun([{ id: 'a' }])), 'SUCCEEDED');
  });

  it('retries loading the input after a short database problem', async () => {
    let failures = 2;
    const queue: WorkQueue = {
      ...engine.queue,
      loadInput: (...args) => {
        failures -= 1;
        return failures >= 0
          ? Promise.reject(new ApplicationError('TEMPORARILY_UNAVAILABLE', 'down'))
          : engine.queue.loadInput(...args);
      },
    };
    startWorker({ queue });
    const run = await startRun([{ id: 'a' }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    assert.equal((await taskOf(run))['attempt_count'], 1);
  });
});
