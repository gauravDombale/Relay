import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Completion } from '@relay/application';
import { decideControl, runStates, type RunControl } from '@relay/domain';
import { createRecoveryQueue, withTenant, withTransaction } from '@relay/persistence';
import { assertProblem, type Answer } from '../support/api.ts';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

const worker = randomUUID();
const controls = ['pause', 'resume'] as const;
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
const recovery = () => createRecoveryQueue(engine.schedulerPool);
const admin = async (text: string, values: unknown[]) =>
  (await engine.api.database.admin(text, values)).rows;
const control = (run: string, name: RunControl) => engine.control(tenant, run, name);
function assertStatus(answer: Answer, run: string, status: string): void {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body, { id: run, status });
}
const nodesOf = (tasks: readonly ClaimedTask[]) => tasks.map(({ nodeId }) => nodeId).sort();

describe('pausing', () => {
  it('prevents claims, and a run that never started goes back to the queue', async () => {
    const run = await start([{ id: 'a' }]);
    assertStatus(await control(run, 'pause'), run, 'PAUSED');
    assert.deepEqual(await engine.claim(worker), []);
    assertStatus(await control(run, 'resume'), run, 'QUEUED');
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['a']);
    assert.deepEqual(await engine.events(run), [
      'RUN_CREATED',
      'RUN_PAUSED',
      'RUN_RESUMED',
      'RUN_STARTED',
      'TASK_STARTED a',
    ]);
  });

  it('lets running work finish, and holds back everything that it makes ready', async () => {
    const run = await start([
      { id: 'first' },
      { id: 'retried' },
      { id: 'other' },
      { id: 'child', dependsOn: ['first'] },
      { id: 'joined', dependsOn: ['first', 'other'] },
    ]);
    const byNode = new Map((await engine.claim(worker)).map((task) => [task.nodeId, task]));
    const task = (node: string) => byNode.get(node) ?? assert.fail(`${node} was not claimed`);
    assertStatus(await control(run, 'pause'), run, 'PAUSED');

    const beat = await engine.queue.heartbeat(worker, task('first'), 30_000);
    assert.equal(beat.result, 'EXTENDED', 'nothing asks it to stop');
    assert.equal(await engine.succeed(worker, task('first')), 'ACCEPTED');
    assert.equal(await engine.queue.complete(worker, task('retried'), retry), 'ACCEPTED');
    assert.equal(await recovery().promoteRetries(tenant.id, 10), 1);
    assert.deepEqual(await engine.states(run), {
      first: 'SUCCEEDED',
      retried: 'READY',
      other: 'RUNNING',
      child: 'READY',
      joined: 'BLOCKED',
    });
    assert.deepEqual(await engine.claim(worker), []);
    await engine.assertConsistent();

    assertStatus(await control(run, 'resume'), run, 'RUNNING');
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['child', 'retried']);
    // 'joined' had only one parent done during the pause. Nothing of the pause may stick to it.
    await engine.succeed(worker, task('other'));
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['joined']);
  });

  it('holds back the task of a lost worker', async () => {
    const run = await start([{ id: 'a' }]);
    await claimOne(100);
    assertStatus(await control(run, 'pause'), run, 'PAUSED');
    await delay(120);
    const expired = (await recovery().expiredLeases(100)).find((lease) => lease.runId === run);
    assert.ok(expired);
    assert.equal(await recovery().settleExpired(expired, retry), true);
    assert.equal(await recovery().promoteRetries(tenant.id, 10), 1);
    assert.deepEqual(await engine.claim(worker), []);
    assertStatus(await control(run, 'resume'), run, 'RUNNING');
    assert.equal((await claimOne()).attempt, 2);
  });

  it('does not keep a run open when its last task ends', async () => {
    for (const [end, status] of [
      ['succeed', 'SUCCEEDED'],
      ['fail', 'FAILED'],
    ] as const) {
      const run = await start([{ id: 'a' }]);
      const task = await claimOne();
      assertStatus(await control(run, 'pause'), run, 'PAUSED');
      await engine[end](worker, task);
      assert.equal(await engine.runStatus(run), status);
      assertProblem(await control(run, 'resume'), 409, 'INVALID_TRANSITION');
    }
  });

  it('affects no other run, and keeps the place in the queue', async () => {
    const [first, second] = await engine.runs(tenant, [{ id: 'a' }], 2);
    assert.ok(first && second);
    assertStatus(await control(first, 'pause'), first, 'PAUSED');
    assert.equal((await claimOne()).runId, second);
    const [third] = await engine.runs(tenant, [{ id: 'a' }]);
    assertStatus(await control(first, 'resume'), first, 'QUEUED');
    assert.equal((await claimOne()).runId, first, 'it waited longer than the third');
    assert.equal((await claimOne()).runId, third);
  });

  it('can be repeated, with one event and one audit entry for each change', async () => {
    const run = await start([{ id: 'a' }]);
    for (const [name, status] of [
      ['pause', 'PAUSED'],
      ['resume', 'QUEUED'],
    ] as const) {
      const answers = await Promise.all(Array.from({ length: 10 }, () => control(run, name)));
      for (const answer of answers) assertStatus(answer, run, status);
    }
    assert.deepEqual(await engine.events(run), ['RUN_CREATED', 'RUN_PAUSED', 'RUN_RESUMED']);
    const audited = await admin(
      `SELECT action, actor_id AS actor, outcome, details FROM relay.audit_events
       WHERE action IN ('run.pause', 'run.resume') AND resource_id = $1 ORDER BY at`,
      [run],
    );
    const entry = { actor: tenant.owner.id, outcome: 'ALLOWED' };
    assert.deepEqual(audited, [
      { ...entry, action: 'run.pause', details: { status: 'PAUSED' } },
      { ...entry, action: 'run.resume', details: { status: 'QUEUED' } },
    ]);
  });

  it('follows the control table of the domain in every state', async () => {
    for (const name of controls) {
      for (const state of runStates) {
        const run = await start([{ id: 'a' }]);
        const started = state !== 'QUEUED';
        const task = started ? await claimOne() : undefined;
        if (state === 'PAUSED') await control(run, 'pause');
        if (state === 'CANCELLING' || state === 'CANCELLED') await control(run, 'cancel');
        if (task && (state === 'SUCCEEDED' || state === 'CANCELLED')) {
          await engine.succeed(worker, task);
        }
        if (task && state === 'FAILED') await engine.fail(worker, task);
        assert.equal(await engine.runStatus(run), state);
        const before = await engine.snapshot();
        const decision = decideControl(state, name, started);
        const answer = await control(run, name);
        if (decision.kind === 'rejected') assertProblem(answer, 409, 'INVALID_TRANSITION');
        else assertStatus(answer, run, decision.kind === 'change' ? decision.to : state);
        if (decision.kind !== 'change') assert.deepEqual(await engine.snapshot(), before);
        await engine.hideOldWork();
      }
    }
  });

  it('leaves nothing behind when its last statement fails', async () => {
    const run = await start([{ id: 'a' }]);
    await engine.api.database.admin(`
      CREATE FUNCTION public.fail_pause() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER fail_pause BEFORE INSERT ON relay.audit_events
        FOR EACH ROW WHEN (NEW.action = 'run.pause') EXECUTE FUNCTION public.fail_pause()`);
    const before = await engine.snapshot();
    try {
      assertProblem(await control(run, 'pause'), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await engine.snapshot(), before);
    } finally {
      await engine.api.database.admin(
        'DROP TRIGGER fail_pause ON relay.audit_events; DROP FUNCTION public.fail_pause',
      );
    }
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['a']);
  });
});

describe('a pause that races', () => {
  const pause = (run: string) => ['control_run', () => control(run, 'pause')] as const;

  it('before a claim leaves nothing to claim', async () => {
    const run = await start([{ id: 'a' }]);
    const [answer, claimed] = await engine.inOrder(tenant, pause(run), [
      'claim_tasks',
      () => engine.claim(worker),
    ]);
    assertStatus(answer, run, 'PAUSED');
    assert.deepEqual(claimed, []);
  });

  it('after a claim lets that attempt finish', async () => {
    const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const [claimed, answer] = await engine.inOrder(
      tenant,
      ['claim_tasks', () => engine.claim(worker)],
      pause(run),
    );
    assertStatus(answer, run, 'PAUSED');
    assert.ok(claimed[0]);
    assert.equal(await engine.succeed(worker, claimed[0]), 'ACCEPTED');
    assert.deepEqual(await engine.states(run), { a: 'SUCCEEDED', b: 'READY' });
    assert.deepEqual(await engine.claim(worker), []);
  });

  it('with a completion holds back the next task in either order', async () => {
    for (const pauseFirst of [true, false]) {
      const run = await start([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
      const task = await claimOne();
      const complete = ['complete_task', () => engine.succeed(worker, task)] as const;
      if (pauseFirst) await engine.inOrder(tenant, pause(run), complete);
      else await engine.inOrder(tenant, complete, pause(run));
      assert.deepEqual(await engine.states(run), { a: 'SUCCEEDED', b: 'READY' });
      assert.deepEqual(await engine.claim(worker), []);
      assertStatus(await control(run, 'resume'), run, 'RUNNING');
      assert.deepEqual(nodesOf(await engine.claim(worker)), ['b']);
    }
  });

  it('with many workers never lets a task start during a pause, and loses none', async () => {
    const runs = await engine.runs(
      tenant,
      [
        { id: 'a' },
        { id: 'b', dependsOn: ['a'] },
        { id: 'c', dependsOn: ['a'] },
        { id: 'd', dependsOn: ['b', 'c'] },
      ],
      16,
    );
    const open = new Set(runs);
    const deadline = performance.now() + 20_000;
    const work = async (id: string): Promise<void> => {
      while (open.size > 0) {
        assert.ok(performance.now() < deadline, 'the runs did not finish');
        for (const [index, task] of (await engine.claim(id, 2)).entries()) {
          const again = index === 0 && task.attempt === 1;
          const result: string = again
            ? await engine.queue.complete(id, task, retry)
            : await engine.succeed(id, task);
          assert.equal(result, 'ACCEPTED');
        }
        await recovery().promoteRetries(tenant.id, 10);
        for (const run of open) if ((await engine.runStatus(run)) === 'SUCCEEDED') open.delete(run);
      }
    };
    /** Pauses and resumes until the run has ended, which answers 409. Always ends resumed. */
    const disturb = async (mine: readonly string[]): Promise<void> => {
      for (let round = 0; round < 4; round += 1) {
        for (const name of controls) {
          for (const run of mine) {
            const { status } = await control(run, name);
            assert.ok(status === 200 || status === 409, String(status));
          }
        }
      }
    };
    await Promise.all([
      disturb(runs.slice(0, 8)),
      disturb(runs.slice(8)),
      ...Array.from({ length: 4 }, () => work(randomUUID())),
    ]);
    let pauses = 0;
    for (const run of runs) {
      let paused = false;
      for (const event of await engine.events(run)) {
        if (event === 'RUN_PAUSED') pauses += 1;
        if (event === 'RUN_PAUSED' || event === 'RUN_RESUMED') paused = event === 'RUN_PAUSED';
        assert.ok(!(paused && event.startsWith('TASK_STARTED')), `${run}: ${event}`);
      }
      assert.equal(await engine.runStatus(run), 'SUCCEEDED');
    }
    assert.ok(pauses > 0, 'at least one pause came in time');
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
    for (const control of controls) {
      const path = `/tenants/${tenant.id}/runs/${run}/${control}`;
      const as = (secret: string) =>
        api.send('POST', `/api/v1${path}`, { authorization: `Bearer ${secret}` });
      const before = await engine.snapshot();
      assertProblem(await viewer.call('POST', path), 403, 'FORBIDDEN');
      assertProblem(await as(reader.secret), 403, 'FORBIDDEN');
      assertProblem(await api.send('POST', `/api/v1${path}`, {}), 401, 'UNAUTHENTICATED');
      const forged = await editor.call('POST', path, {}, { 'x-csrf-token': 'wrong' });
      assertProblem(forged, 403, 'CSRF_REJECTED');
      assertProblem(await editor.call('POST', path, { reason: 'x' }), 400, 'INVALID_REQUEST');
      assert.deepEqual(await engine.snapshot(), before);
      const status = control === 'pause' ? 'PAUSED' : 'QUEUED';
      assertStatus(await editor.call('POST', path), run, status);
      assertStatus(await as(writer.secret), run, status);
    }
  });

  it('does not reach another tenant, through the API or the database', async () => {
    const run = await start([{ id: 'a' }]);
    const stranger = await engine.tenant();
    const before = await engine.snapshot();
    for (const name of controls) {
      for (const id of [tenant.id, stranger.id]) {
        const answer = await stranger.owner.call('POST', `/tenants/${id}/runs/${run}/${name}`);
        assertProblem(answer, 404, 'NOT_FOUND');
      }
    }
    // The function has more rights than the API, so it must check the tenant itself.
    const direct = (as: string, target: string, paused: boolean | null = true) =>
      withTenant(engine.api.pool, as, (client) =>
        client.query('SELECT * FROM relay.pause_run($1, $2, $3)', [target, run, paused]),
      );
    await assert.rejects(direct(stranger.id, tenant.id), { code: '42501' });
    await assert.rejects(direct(stranger.id, stranger.id), { code: 'RL006' });
    await assert.rejects(direct(tenant.id, tenant.id, null), { code: '22023' });
    for (const pool of [engine.pool, engine.schedulerPool]) {
      await assert.rejects(
        withTransaction(pool, (client) =>
          client.query('SELECT relay.pause_run(gen_random_uuid(), gen_random_uuid(), true)'),
        ),
        /permission denied/,
      );
    }
    assert.deepEqual(await engine.snapshot(), before);
  });
});
