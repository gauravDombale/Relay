import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Completion } from '@relay/application';
import { decideControl, runStates } from '@relay/domain';
import { createRecoveryQueue, withTenant, withTransaction } from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import type { TaskHandler } from '@relay/task-sdk';
import { Worker } from '@relay/worker/worker';
import { demoHandlers } from '@relay/worker/handlers';
import { assertProblem, field, type Answer } from '../support/api.ts';
import { quiet, TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

const worker = randomUUID();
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
const cancel = (run: string, body?: object) => engine.cancel(tenant, run, body);
const retry: Completion = {
  next: 'RETRY_WAIT',
  delayMs: 0,
  error: { code: 'TRANSIENT', message: 'try again' },
};
const recovery = () => createRecoveryQueue(engine.schedulerPool);
const admin = async (text: string, values: unknown[]) =>
  (await engine.api.database.admin(text, values)).rows;
function assertCancelled(answer: Answer, run: string, status: string): void {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { id: run, status });
}

describe('cancelling', () => {
  it('ends a run that has not started, with both events', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    assertCancelled(await cancel(run, { reason: 'wrong input' }), run, 'CANCELLED');
    assert.deepEqual(await engine.events(run), [
      'RUN_CREATED',
      'RUN_CANCELLING',
      'TASK_CANCELLED a',
      'TASK_CANCELLED b',
      'RUN_CANCELLED',
    ]);
    assert.deepEqual(await engine.claim(worker), []);
    const shown = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}`);
    assert.partialDeepStrictEqual(shown.body, {
      status: 'CANCELLED',
      cancelReason: 'wrong input',
      unfinished: 0,
      startedAt: null,
    });
  });

  it('gives up every pending task at once, and keeps what has already ended', async () => {
    const run = await start([
      { id: 'done' },
      { id: 'failed' },
      { id: 'waiting' },
      { id: 'running' },
      { id: 'ready' },
      { id: 'skipped', dependsOn: ['failed'] },
      { id: 'blocked', dependsOn: ['done', 'running'] },
    ]);
    const byNode = new Map((await engine.claim(worker)).map((task) => [task.nodeId, task]));
    const task = (node: string) => byNode.get(node) ?? assert.fail(`${node} was not claimed`);
    await engine.queue.complete(worker, task('ready'), retry);
    await recovery().promoteRetries(tenant.id, 10);
    await engine.succeed(worker, task('done'));
    await engine.fail(worker, task('failed'));
    await engine.queue.complete(worker, task('waiting'), retry);
    assert.deepEqual(await engine.states(run), {
      done: 'SUCCEEDED',
      failed: 'FAILED',
      waiting: 'RETRY_WAIT',
      running: 'RUNNING',
      ready: 'READY',
      skipped: 'SKIPPED',
      blocked: 'BLOCKED',
    });

    assertCancelled(await cancel(run), run, 'CANCELLING');
    await engine.assertConsistent();
    const ended = {
      done: 'SUCCEEDED',
      failed: 'FAILED',
      waiting: 'CANCELLED',
      ready: 'CANCELLED',
      skipped: 'SKIPPED',
      blocked: 'CANCELLED',
    };
    assert.deepEqual(await engine.states(run), { ...ended, running: 'RUNNING' });
    assert.equal(await recovery().promoteRetries(tenant.id, 10), 0);

    assert.equal(await engine.succeed(worker, task('running')), 'ACCEPTED');
    assert.deepEqual(await engine.states(run), { ...ended, running: 'CANCELLED' });
    assert.equal(await engine.runStatus(run), 'CANCELLED', 'not FAILED, although a task failed');
  });

  it('works while a run is paused', async () => {
    const run = await start([{ id: 'a' }]);
    await admin("UPDATE relay.workflow_runs SET status = 'PAUSED' WHERE id = $1", [run]);
    await admin('UPDATE relay.task_runs SET claimable = false WHERE run_id = $1', [run]);
    assertCancelled(await cancel(run), run, 'CANCELLED');
  });

  it('ends although the worker of a running task is lost', async () => {
    const run = await start([{ id: 'pay', type: 'demo.charge' }]);
    await claimOne(100);
    assertCancelled(await cancel(run), run, 'CANCELLING');
    await delay(120);
    await new Scheduler({
      queue: recovery(),
      logger: quiet,
      sweepMs: 50,
      reconcileMs: 50,
    }).sweep();
    assert.equal(await engine.runStatus(run), 'CANCELLED');
    // Nobody knows whether the payment happened, and the task still says so.
    assert.deepEqual(
      await admin("SELECT state, error ->> 'code' AS code FROM relay.task_runs WHERE run_id = $1", [
        run,
      ]),
      [{ state: 'CANCELLED', code: 'REVIEW_REQUIRED' }],
    );
  });

  it('can be repeated, and keeps the first reason and one audit entry', async () => {
    const run = await start([{ id: 'a' }]);
    const task = await claimOne();
    const answers = await Promise.all(
      Array.from({ length: 10 }, (_, index) => cancel(run, { reason: `reason ${index}` })),
    );
    for (const answer of answers) assertCancelled(answer, run, 'CANCELLING');
    await engine.succeed(worker, task);
    const before = await engine.snapshot();
    assertCancelled(await cancel(run, { reason: 'late' }), run, 'CANCELLED');
    assert.deepEqual(await engine.snapshot(), before);
    const audited = await admin(
      `SELECT actor_id AS actor, outcome, details FROM relay.audit_events
       WHERE action = 'run.cancel' AND resource_id = $1`,
      [run],
    );
    assert.deepEqual(audited, [
      { actor: tenant.owner.id, outcome: 'ALLOWED', details: { status: 'CANCELLING' } },
    ]);
  });

  it('is refused after a run has succeeded or failed, and changes nothing', async () => {
    for (const end of ['succeed', 'fail'] as const) {
      const run = await start([{ id: 'a' }]);
      await engine[end](worker, await claimOne());
      const before = await engine.snapshot();
      assertProblem(await cancel(run), 409, 'INVALID_TRANSITION');
      assert.deepEqual(await engine.snapshot(), before);
    }
  });

  it('follows the control table of the domain in every state', async () => {
    for (const state of runStates) {
      const run = await start([{ id: 'a' }]);
      const task = await claimOne();
      if (state === 'QUEUED' || state === 'PAUSED') {
        await admin('UPDATE relay.workflow_runs SET status = $2 WHERE id = $1', [run, state]);
      }
      if (state === 'CANCELLING' || state === 'CANCELLED') await cancel(run);
      if (state === 'SUCCEEDED' || state === 'CANCELLED') await engine.succeed(worker, task);
      if (state === 'FAILED') await engine.fail(worker, task);
      assert.equal(await engine.runStatus(run), state);
      const decision = decideControl(state, 'cancel', true);
      const answer = await cancel(run);
      if (decision.kind === 'rejected') assertProblem(answer, 409, 'INVALID_TRANSITION');
      else assertCancelled(answer, run, decision.kind === 'change' ? decision.to : state);
    }
  });

  it('leaves nothing behind when its last statement fails', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    await engine.api.database.admin(`
      CREATE FUNCTION public.fail_cancel() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER fail_cancel BEFORE INSERT ON relay.audit_events
        FOR EACH ROW WHEN (NEW.action = 'run.cancel') EXECUTE FUNCTION public.fail_cancel()`);
    const before = await engine.snapshot();
    try {
      assertProblem(await cancel(run), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await engine.snapshot(), before);
    } finally {
      await engine.api.database.admin(
        'DROP TRIGGER fail_cancel ON relay.audit_events; DROP FUNCTION public.fail_cancel',
      );
    }
    assertCancelled(await cancel(run), run, 'CANCELLED');
  });
});

describe('a cancel that races (F13)', () => {
  /** Queues the calls behind the tenant's lock in the given order, then lets them run. */
  async function inOrder<A, B>(
    first: [query: string, call: () => Promise<A>],
    second: [query: string, call: () => Promise<B>],
  ): Promise<[A, B]> {
    const waiting = async (query: string) =>
      (
        await admin(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
          [`%relay.${query}%`],
        )
      )[0];
    const calls = await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      const a = first[1]();
      await waitFor(`${first[0]} to wait`, () => waiting(first[0]), 400);
      const b = second[1]();
      await waitFor(`${second[0]} to wait`, () => waiting(second[0]), 400);
      return { a, b }; // Wrapped, so that the lock is released before they are awaited.
    });
    return Promise.all([calls.a, calls.b]);
  }

  it('before a claim leaves nothing to claim', async () => {
    const run = await start([{ id: 'a' }]);
    const [answer, claimed] = await inOrder(
      ['control_run', () => cancel(run)],
      ['claim_tasks', () => engine.claim(worker)],
    );
    assertCancelled(answer, run, 'CANCELLED');
    assert.deepEqual(claimed, []);
  });

  it('after a claim lets the attempt end, and discards its result', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const [claimed, answer] = await inOrder(
      ['claim_tasks', () => engine.claim(worker)],
      ['control_run', () => cancel(run)],
    );
    assertCancelled(answer, run, 'CANCELLING');
    assert.ok(claimed[0]);
    const beat = await engine.queue.heartbeat(worker, claimed[0], 30_000);
    assert.equal(beat.result, 'CANCEL_REQUESTED');
    await engine.succeed(worker, claimed[0]);
    assert.deepEqual(await engine.states(run), { a: 'CANCELLED', b: 'CANCELLED' });
  });

  it('before a completion wins, so the result is discarded', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const task = await claimOne();
    const [answer, result] = await inOrder(
      ['control_run', () => cancel(run)],
      ['complete_task', () => engine.succeed(worker, task)],
    );
    assertCancelled(answer, run, 'CANCELLING');
    assert.equal(result, 'ACCEPTED');
    assert.deepEqual(await engine.states(run), { a: 'CANCELLED', b: 'CANCELLED' });
    assert.equal(await engine.runStatus(run), 'CANCELLED');
    const stored = await admin('SELECT output FROM relay.task_runs WHERE run_id = $1', [run]);
    assert.deepEqual(stored, [{ output: null }, { output: null }]);
  });

  it('after a completion keeps the success, and gives up what it made ready', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const task = await claimOne();
    const [result, answer] = await inOrder(
      ['complete_task', () => engine.succeed(worker, task)],
      ['control_run', () => cancel(run)],
    );
    assert.equal(result, 'ACCEPTED');
    assertCancelled(answer, run, 'CANCELLED');
    assert.deepEqual(await engine.states(run), { a: 'SUCCEEDED', b: 'CANCELLED' });
  });

  it('after the last completion is refused', async () => {
    const run = await start([{ id: 'a' }]);
    const task = await claimOne();
    const [, answer] = await inOrder(
      ['complete_task', () => engine.succeed(worker, task)],
      ['control_run', () => cancel(run)],
    );
    assertProblem(answer, 409, 'INVALID_TRANSITION');
    assert.equal(await engine.runStatus(run), 'SUCCEEDED');
  });

  it('with many workers and retries never lets work start or succeed afterwards', async () => {
    const nodes = [
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['a'] },
      { id: 'd', dependsOn: ['b', 'c'] },
    ];
    const runs = await engine.runs(tenant, nodes, 24);
    const open = new Set(runs);
    const deadline = performance.now() + 20_000;
    const work = async (id: string): Promise<void> => {
      while (open.size > 0) {
        assert.ok(performance.now() < deadline, 'the runs did not finish');
        const tasks = await engine.claim(id, 3);
        for (const [index, task] of tasks.entries()) {
          const again = index === 0 && task.attempt === 1;
          const result: string = again
            ? await engine.queue.complete(id, task, retry)
            : await engine.succeed(id, task);
          assert.equal(result, 'ACCEPTED');
        }
        await recovery().promoteRetries(tenant.id, 10);
        for (const run of open) {
          if (['SUCCEEDED', 'CANCELLED'].includes(await engine.runStatus(run))) open.delete(run);
        }
      }
    };
    const cancelAll = async (): Promise<Answer[]> => {
      const answers: Answer[] = [];
      for (const run of runs) {
        await delay(5); // Spreads the cancels over the work. The checks hold for any timing.
        answers.push(await cancel(run));
      }
      return answers;
    };
    const [answers] = await Promise.all([
      cancelAll(),
      ...Array.from({ length: 4 }, () => work(randomUUID())),
    ]);
    for (const [index, run] of runs.entries()) {
      const answer = answers[index] ?? assert.fail();
      const status = await engine.runStatus(run);
      if (status === 'SUCCEEDED') {
        assertProblem(answer, 409, 'INVALID_TRANSITION');
        continue;
      }
      assert.equal(status, 'CANCELLED');
      assert.equal(answer.status, 200);
      const events = await engine.events(run);
      const later = events.slice(events.indexOf('RUN_CANCELLING') + 1);
      const wrong = later.filter((event) => !/^(TASK|RUN)_CANCELLED/.test(event));
      assert.deepEqual(wrong, [], run);
      assert.equal(later.at(-1), 'RUN_CANCELLED');
    }
    const cancelled = answers.filter(({ status }) => status === 200).length;
    assert.ok(cancelled > 0, 'at least one cancel came in time');
  });
});

describe('a worker whose run is cancelled', () => {
  async function runHandler(type: string, handle: TaskHandler) {
    const program = new Worker({
      workerId: randomUUID(),
      queue: engine.queue,
      registry: {
        supported: demoHandlers.map((handler) => ({ type: handler.type, version: 1 })),
        find: () => handle,
      },
      logger: quiet,
      concurrency: 2,
      leaseMs: 30_000,
      heartbeatMs: 50,
      pollMs: { min: 10, max: 50 },
      drainMs: 5_000,
    });
    const run = await start([
      { id: 'a', type },
      { id: 'b', dependsOn: ['a'] },
    ]);
    program.start();
    try {
      await waitFor('the handler to start', async () =>
        (await engine.states(run))['a'] === 'RUNNING' ? true : undefined,
      );
      assertCancelled(await cancel(run), run, 'CANCELLING');
      await waitFor('the run to end', async () =>
        (await engine.runStatus(run)) === 'CANCELLED' ? true : undefined,
      );
    } finally {
      await program.stop();
    }
    const tasks = await admin(
      `SELECT k.state, k.attempt_count AS attempts, a.outcome, k.error ->> 'code' AS code, k.output
       FROM relay.task_runs k JOIN relay.task_attempts a ON a.task_id = k.id
       WHERE k.run_id = $1`,
      [run],
    );
    return tasks;
  }
  const untilAborted: TaskHandler = async (_input, { signal }) => {
    await delay(20_000, undefined, { signal });
    return {};
  };
  const ended = { state: 'CANCELLED', attempts: 1, outcome: 'CANCELLED', output: null };

  it('stops its handler, and says why', async () => {
    assert.deepEqual(await runHandler('demo.extract', untilAborted), [
      { ...ended, code: 'CANCELLED' },
    ]);
  });

  it('asks for a review if an effect that cannot be repeated was interrupted', async () => {
    assert.deepEqual(await runHandler('demo.charge', untilAborted), [
      { ...ended, code: 'REVIEW_REQUIRED' },
    ]);
  });
});

describe('access', () => {
  it('is given to editors, and to tokens with the scope to write runs', async () => {
    const { api } = engine;
    const name = randomUUID().slice(0, 8);
    const editor = await api.member(tenant.owner, tenant.id, `e-${name}`, 'editor');
    const viewer = await api.member(tenant.owner, tenant.id, `v-${name}`, 'viewer');
    const writer = await api.tokenFor(tenant.owner, tenant.id, ['run:write']);
    const reader = await api.tokenFor(tenant.owner, tenant.id, ['run:read']);
    const run = await start([{ id: 'a' }]);
    const path = `/tenants/${tenant.id}/runs/${run}/cancel`;
    const as = (secret: string) =>
      api.send('POST', `/api/v1${path}`, { authorization: `Bearer ${secret}` }, {});
    const before = await engine.snapshot();
    assertProblem(await viewer.call('POST', path, {}), 403, 'FORBIDDEN');
    assertProblem(await as(reader.secret), 403, 'FORBIDDEN');
    assertProblem(await api.send('POST', `/api/v1${path}`, {}, {}), 401, 'UNAUTHENTICATED');
    assertProblem(
      await editor.call('POST', path, {}, { 'x-csrf-token': 'wrong' }),
      403,
      'CSRF_REJECTED',
    );
    assert.deepEqual(await engine.snapshot(), before);
    const denied = await admin(
      `SELECT actor_id AS actor FROM relay.audit_events
       WHERE action = 'run.cancel' AND outcome = 'DENIED' AND resource_id = $1 ORDER BY at`,
      [run],
    );
    assert.deepEqual(denied, [{ actor: viewer.id }, { actor: reader.id }]);
    assertCancelled(await editor.call('POST', path, {}), run, 'CANCELLED');
    const other = await start([{ id: 'a' }]);
    const answer = await api.send(
      'POST',
      `/api/v1/tenants/${tenant.id}/runs/${other}/cancel`,
      { authorization: `Bearer ${writer.secret}` },
      {},
    );
    assertCancelled(answer, other, 'CANCELLED');
  });

  it('does not reach another tenant, through the API or the database', async () => {
    const run = await start([{ id: 'a' }]);
    const stranger = await engine.tenant();
    const before = await engine.snapshot();
    for (const id of [tenant.id, stranger.id]) {
      const answer = await stranger.owner.call('POST', `/tenants/${id}/runs/${run}/cancel`, {});
      assertProblem(answer, 404, 'NOT_FOUND');
    }
    assertProblem(await cancel(randomUUID()), 404, 'NOT_FOUND');
    // The function has more rights than the API, so it must check the tenant itself.
    const direct = (as: string, target: string) =>
      withTenant(engine.api.pool, as, (client) =>
        client.query('SELECT * FROM relay.cancel_run($1, $2, NULL)', [target, run]),
      );
    await assert.rejects(direct(stranger.id, tenant.id), { code: '42501' });
    await assert.rejects(direct(stranger.id, stranger.id), { code: 'RL006' });
    assert.deepEqual(await engine.snapshot(), before);
  });

  it('is checked again inside the transaction, and is not given to workers', async () => {
    const run = await start([{ id: 'a' }]);
    const stranger = await engine.tenant();
    const control = `SELECT relay.control_run($1, 'user', $2, '{owner}', 'r', $3, $4, NULL)`;
    const call = (actor: string, name = 'cancel') =>
      withTransaction(engine.api.pool, (client) =>
        client.query(control, [tenant.id, actor, run, name]),
      );
    await assert.rejects(call(stranger.owner.id), { code: 'RL003' });
    await assert.rejects(call(tenant.owner.id, 'explode'), { code: '22023' });
    for (const pool of [engine.pool, engine.schedulerPool]) {
      for (const statement of [
        'SELECT relay.cancel_run(gen_random_uuid(), gen_random_uuid(), NULL)',
        "SELECT relay.control_run(NULL, 'user', NULL, NULL, NULL, NULL, 'cancel', NULL)",
      ]) {
        await assert.rejects(
          withTransaction(pool, (client) => client.query(statement)),
          /permission denied/,
        );
      }
    }
    assert.equal(await engine.runStatus(run), 'QUEUED');
  });

  it('needs no body', async () => {
    const run = await start([{ id: 'a' }]);
    const path = `/tenants/${tenant.id}/runs/${run}/cancel`;
    assertCancelled(await tenant.owner.call('POST', path), run, 'CANCELLED');
  });

  it('refuses invalid reasons', async () => {
    const run = await start([{ id: 'a' }]);
    for (const body of [
      { reason: '' },
      { reason: 'x'.repeat(201) },
      { reason: 'a\0b' },
      { reason: 1 },
      { why: 'x' },
    ]) {
      assertProblem(await cancel(run, body), 400, 'INVALID_REQUEST');
    }
    assert.equal(field((await cancel(run, { reason: 'é'.repeat(200) })).body, 'id'), run);
  });
});
