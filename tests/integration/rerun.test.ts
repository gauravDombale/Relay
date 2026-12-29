import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Completion, Recovery } from '@relay/application';
import { runStates, type RerunMode } from '@relay/domain';
import { createRecoveryQueue, withTenant, withTransaction } from '@relay/persistence';
import { assertProblem, field, type Answer } from '../support/api.ts';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

const worker = randomUUID();
const modes = ['FULL', 'FROM_FAILED'] as const;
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

const admin = async (text: string, values: unknown[] = []) =>
  (await engine.api.database.admin(text, values)).rows;
const recovery = () => createRecoveryQueue(engine.schedulerPool);

async function start(nodes: readonly TestNode[], input: object = {}): Promise<string> {
  const [run] = await engine.runs(tenant, nodes, 1, input);
  return run ?? assert.fail();
}
async function claimOne(leaseMs?: number): Promise<ClaimedTask> {
  const [task] = await engine.claim(worker, 1, leaseMs);
  return task ?? assert.fail('nothing to claim');
}
/** Runs every task that becomes ready. The named ones fail. Returns the nodes in order. */
async function finish(...failing: string[]): Promise<string[]> {
  const ran: string[] = [];
  for (;;) {
    const [task] = await engine.claim(worker, 1);
    if (task === undefined) return ran;
    ran.push(task.nodeId);
    const failed = failing.includes(task.nodeId);
    assert.equal(await engine[failed ? 'fail' : 'succeed'](worker, task), 'ACCEPTED');
  }
}

interface Options {
  readonly key?: string;
  readonly acknowledge?: readonly string[];
}
function rerun(run: string, mode: RerunMode, options: Options = {}): Promise<Answer> {
  const { key = randomUUID(), ...body } = options;
  return tenant.owner.call(
    'POST',
    `/tenants/${tenant.id}/runs/${run}/rerun`,
    { mode, ...body },
    { 'idempotency-key': key },
  );
}
async function rerunId(run: string, mode: RerunMode, options?: Options): Promise<string> {
  const answer = await rerun(run, mode, options);
  assert.equal(answer.status, 202, JSON.stringify(answer.body));
  return field(answer.body, 'id');
}

const graph: TestNode[] = [
  { id: 'fetch' },
  { id: 'side' },
  {
    id: 'bad',
    dependsOn: ['fetch'],
    input: { page: { $ref: { from: 'node', node: 'fetch', path: ['from'] } } },
  },
  { id: 'after', dependsOn: ['bad'] },
  { id: 'join', dependsOn: ['side', 'after'] },
];
/** A run in which 'fetch' and 'side' succeeded, 'bad' failed, and the rest was skipped. */
async function failedRun(): Promise<string> {
  const run = await start(graph, { order: 7 });
  await finish('bad');
  assert.equal(await engine.runStatus(run), 'FAILED');
  return run;
}
/** Everything stored about one run. */
const stored = (run: string) =>
  admin(
    `SELECT to_jsonb(r) AS run,
       (SELECT jsonb_agg(to_jsonb(k) ORDER BY k.id) FROM relay.task_runs k WHERE k.run_id = r.id) AS tasks,
       (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.task_id, a.attempt_no)
        FROM relay.task_attempts a WHERE a.run_id = r.id) AS attempts,
       (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.seq) FROM relay.run_events e WHERE e.run_id = r.id) AS events
     FROM relay.workflow_runs r WHERE r.id = $1`,
    [run],
  );

describe('rerunning from what failed', () => {
  it('keeps what succeeded, runs only the rest, and leaves the earlier run alone', async () => {
    const source = await failedRun();
    const before = await stored(source);
    const answer = await rerun(source, 'FROM_FAILED');
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    const run = field(answer.body, 'id');
    assert.notEqual(run, source);
    assert.equal(answer.headers['location'], `/api/v1/tenants/${tenant.id}/runs/${run}`);
    assert.equal(answer.headers['idempotency-replayed'], 'false');
    assert.deepEqual(await engine.states(run), {
      fetch: 'SUCCEEDED',
      side: 'SUCCEEDED',
      bad: 'READY',
      after: 'BLOCKED',
      join: 'BLOCKED',
    });
    const path = `/tenants/${tenant.id}/runs/${run}`;
    assert.partialDeepStrictEqual((await tenant.owner.call('GET', path)).body, {
      status: 'QUEUED',
      version: 1,
      input: { order: 7 },
      total: 5,
      succeeded: 2,
      unfinished: 3,
      rerunOf: source,
      rerunMode: 'FROM_FAILED',
    });
    await engine.assertConsistent();
    assert.deepEqual(await recovery().findInconsistencies(tenant.id), []);

    const task = await claimOne();
    const loaded = await engine.queue.loadInput(worker, task);
    assert.deepEqual(loaded?.outputs, { fetch: { from: 'fetch' } }, 'the kept output is used');
    await engine.succeed(worker, task);
    assert.deepEqual(await finish(), ['after', 'join']);
    assert.equal(await engine.runStatus(run), 'SUCCEEDED');
    assert.deepEqual((await engine.events(run)).slice(0, 5), [
      'RUN_CREATED',
      'TASK_IMPORTED fetch',
      'TASK_IMPORTED side',
      'RUN_STARTED',
      'TASK_STARTED bad',
    ]);
    const tasks = await admin(
      `SELECT node_id AS node, imported, attempt_count AS attempts, output
       FROM relay.task_runs WHERE run_id = $1 AND node_id IN ('fetch', 'bad') ORDER BY node_index`,
      [run],
    );
    assert.deepEqual(tasks, [
      { node: 'fetch', imported: true, attempts: 0, output: { from: 'fetch' } },
      { node: 'bad', imported: false, attempts: 1, output: { from: 'bad' } },
    ]);
    assert.deepEqual(await stored(source), before);
  });

  it('can continue a run that itself continued another', async () => {
    const first = await failedRun();
    const second = await rerunId(first, 'FROM_FAILED');
    assert.deepEqual(await finish('after'), ['bad', 'after']);
    const third = await rerunId(second, 'FROM_FAILED');
    assert.deepEqual(await finish(), ['after', 'join']);
    assert.equal(await engine.runStatus(third), 'SUCCEEDED');
  });

  it('continues a cancelled run, also one that never started', async () => {
    const source = await start(graph);
    const kept = await claimOne(); // 'fetch' or 'side'. Both are ready.
    await engine.succeed(worker, kept);
    await engine.cancel(tenant, source);
    await rerunId(source, 'FROM_FAILED');
    const rest = graph.map(({ id }) => id).filter((id) => id !== kept.nodeId);
    assert.deepEqual((await finish()).sort(), rest.sort());

    const untouched = await start(graph);
    await engine.cancel(tenant, untouched);
    await rerunId(untouched, 'FROM_FAILED');
    assert.equal((await finish()).length, 5);
  });
});

describe('a full rerun', () => {
  it('runs everything again with the version and input of the earlier run', async () => {
    const source = await failedRun();
    const [{ workflow } = {}] = await admin(
      'SELECT workflow_id AS workflow FROM relay.workflow_runs WHERE id = $1',
      [source],
    );
    const path = `/tenants/${tenant.id}/workflows/${String(workflow)}`;
    const definition = {
      schemaVersion: 1,
      nodes: [{ id: 'new', type: 'demo.extract', handlerVersion: 1 }],
    };
    await tenant.owner.call('PATCH', path + '/draft', { definition }, { 'if-match': '"1"' });
    const published = await tenant.owner.call('POST', `${path}/publish`, undefined, {
      'if-match': '"2"',
    });
    assert.equal(published.status, 201, JSON.stringify(published.body));

    const run = await rerunId(source, 'FULL');
    assert.partialDeepStrictEqual(
      (await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}`)).body,
      { version: 1, input: { order: 7 }, succeeded: 0, rerunOf: source, rerunMode: 'FULL' },
    );
    assert.deepEqual((await finish()).sort(), ['after', 'bad', 'fetch', 'join', 'side']);
    assert.equal(await engine.runStatus(run), 'SUCCEEDED');
    assert.ok(!(await engine.events(run)).some((event) => event.startsWith('TASK_IMPORTED')));
    await rerunId(run, 'FULL'); // Also after a success.
  });
});

describe('an effect that may have happened', () => {
  const failure = (more: object = {}) => ({ code: 'TRANSIENT' as const, message: 'no', ...more });
  const retry = (more?: object): Completion & Recovery => ({
    next: 'RETRY_WAIT',
    delayMs: 0,
    error: failure(more),
  });
  const known = { effectNotPerformed: true };
  const complete = (completion: Completion) => async () => {
    assert.equal(await engine.queue.complete(worker, await claimOne(), completion), 'ACCEPTED');
    await recovery().promoteRetries(tenant.id, 10);
  };
  const failed = (more?: object) => complete({ next: 'FAILED', error: failure(more) });

  /** What happens to a single task, and whether somebody must check its effect. */
  const cases: [string, string, (() => Promise<void>)[], boolean][] = [
    ['a payment with an unknown result', 'demo.charge', [complete(retry())], true],
    ['a payment that certainly did not happen', 'demo.charge', [failed(known)], false],
    ['a notification with an unknown result', 'demo.notify', [failed()], true],
    ['a notification that was refused', 'demo.notify', [failed(known)], false],
    ['an unknown result before a refusal', 'demo.notify', [complete(retry()), failed(known)], true],
    ['work without an effect', 'demo.extract', [failed()], false],
  ];
  for (const [name, type, steps, needed] of cases) {
    it(`${needed ? 'must be' : 'need not be'} checked: ${name}`, async () => {
      const source = await start([{ id: 'only', type, maxAttempts: 2 }]);
      for (const step of steps) await step();
      assert.equal(await engine.runStatus(source), 'FAILED');
      for (const mode of modes) {
        const before = await engine.snapshot();
        const wrong = await rerun(source, mode, needed ? {} : { acknowledge: ['only'] });
        if (needed) {
          assertProblem(wrong, 409, 'ACKNOWLEDGEMENT_REQUIRED');
          assert.partialDeepStrictEqual(wrong.body, {
            problems: [{ code: 'ACKNOWLEDGEMENT_REQUIRED', path: 'acknowledge', message: 'only' }],
          });
        } else {
          assertProblem(wrong, 422, 'INVALID_INPUT');
        }
        assert.deepEqual(await engine.snapshot(), before);
        await rerunId(source, mode, needed ? { acknowledge: ['only'] } : {});
      }
    });
  }

  it('includes a success that came after the cancel, and a lost worker', async () => {
    const cancelled = await start([{ id: 'pay', type: 'demo.charge' }]);
    const task = await claimOne();
    await engine.cancel(tenant, cancelled);
    assert.equal(await engine.succeed(worker, task), 'ACCEPTED');
    assert.equal(await engine.runStatus(cancelled), 'CANCELLED');

    const lost = await start([{ id: 'pay', type: 'demo.charge' }]);
    await claimOne(100);
    await delay(120);
    const expired = (await recovery().expiredLeases(100)).find((lease) => lease.runId === lost);
    assert.ok(expired);
    await recovery().settleExpired(expired, retry());
    assert.equal(await engine.runStatus(lost), 'FAILED');
    for (const run of [cancelled, lost]) {
      assertProblem(await rerun(run, 'FROM_FAILED'), 409, 'ACKNOWLEDGEMENT_REQUIRED');
      await rerunId(run, 'FROM_FAILED', { acknowledge: ['pay'] });
    }
  });

  it('names every such task, and records who accepted which', async () => {
    const source = await start([
      { id: 'pay', type: 'demo.charge' },
      { id: 'tell', type: 'demo.notify' },
      { id: 'plain' },
    ]);
    await finish('pay', 'tell', 'plain');
    const answer = await rerun(source, 'FROM_FAILED', { acknowledge: ['pay'] });
    assertProblem(answer, 409, 'ACKNOWLEDGEMENT_REQUIRED');
    assert.partialDeepStrictEqual(answer.body, { problems: [{ message: 'tell' }] });
    const extra = { acknowledge: ['pay', 'tell', 'plain'] };
    assertProblem(await rerun(source, 'FROM_FAILED', extra), 422, 'INVALID_INPUT');
    const run = await rerunId(source, 'FROM_FAILED', { acknowledge: ['tell', 'pay'] });
    const audited = await admin(
      `SELECT actor_id AS actor, outcome, details - 'versionId' AS details
       FROM relay.audit_events WHERE action = 'run.rerun' AND resource_id = $1`,
      [run],
    );
    assert.deepEqual(audited, [
      {
        actor: tenant.owner.id,
        outcome: 'ALLOWED',
        details: { rerunOf: source, mode: 'FROM_FAILED', acknowledged: ['pay', 'tell'] },
      },
    ]);
  });
});

describe('a rerun request', () => {
  it('needs a run that has ended, with something left to do', async () => {
    for (const state of runStates) {
      const source = await start([{ id: 'a' }]);
      const task = state === 'QUEUED' ? undefined : await claimOne();
      if (state === 'PAUSED') await engine.control(tenant, source, 'pause');
      if (state === 'CANCELLING' || state === 'CANCELLED') await engine.cancel(tenant, source);
      if (task && (state === 'SUCCEEDED' || state === 'CANCELLED')) {
        await engine.succeed(worker, task);
      }
      if (task && state === 'FAILED') await engine.fail(worker, task);
      assert.equal(await engine.runStatus(source), state);
      for (const mode of modes) {
        const allowed =
          state === 'FAILED' || state === 'CANCELLED' || (state === 'SUCCEEDED' && mode === 'FULL');
        const before = await engine.snapshot();
        const answer = await rerun(source, mode);
        if (allowed) assert.equal(answer.status, 202, `${state} ${mode}`);
        else {
          assertProblem(answer, 409, 'INVALID_TRANSITION');
          assert.deepEqual(await engine.snapshot(), before);
        }
      }
      await engine.hideOldWork();
    }
  });

  it('creates one run, however often it is repeated', async () => {
    const source = await failedRun();
    const key = randomUUID();
    const send = () => rerun(source, 'FROM_FAILED', { key });
    const answers = await Promise.all(Array.from({ length: 20 }, send));
    for (const { status } of answers) assert.equal(status, 202);
    assert.equal(new Set(answers.map(({ body }) => field(body, 'id'))).size, 1);
    const created = answers.filter(({ headers }) => headers['idempotency-replayed'] === 'false');
    assert.equal(created.length, 1);
    const [count] = await admin(
      'SELECT count(*)::integer AS runs FROM relay.workflow_runs WHERE rerun_of = $1',
      [source],
    );
    assert.deepEqual(count, { runs: 1 });
    assertProblem(await rerun(source, 'FULL', { key }), 409, 'IDEMPOTENCY_MISMATCH');
    const other = await rerunId(source, 'FROM_FAILED');
    assert.notEqual(other, field((await send()).body, 'id'));
  });

  it('respects the quota for the tasks that become ready, and can then be repeated', async () => {
    const source = await failedRun();
    const limit = (column: string, value: number) =>
      admin(`UPDATE relay.tenant_limits SET ${column} = $2 WHERE tenant_id = $1`, [
        tenant.id,
        value,
      ]);
    await limit('max_ready_tasks', 1);
    assertProblem(await rerun(source, 'FULL'), 429, 'QUOTA_EXCEEDED'); // Two would be ready.
    await limit('max_open_runs', 2);
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => rerun(source, 'FROM_FAILED')),
    );
    assert.deepEqual(answers.map(({ status }) => status).sort(), [202, 429, 429, 429, 429, 429]);
    await finish();
    await rerunId(source, 'FROM_FAILED');
  });

  it('leaves nothing behind when its last statement fails', async () => {
    const source = await failedRun();
    const key = randomUUID();
    await admin(`
      CREATE FUNCTION public.fail_rerun() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER fail_rerun BEFORE INSERT ON relay.audit_events
        FOR EACH ROW WHEN (NEW.action = 'run.rerun') EXECUTE FUNCTION public.fail_rerun()`);
    const before = await engine.snapshot();
    try {
      assertProblem(await rerun(source, 'FROM_FAILED', { key }), 500, 'INTERNAL_ERROR');
      assert.deepEqual(await engine.snapshot(), before);
    } finally {
      await admin('DROP TRIGGER fail_rerun ON relay.audit_events; DROP FUNCTION public.fail_rerun');
    }
    await rerunId(source, 'FROM_FAILED', { key });
  });

  it('is refused if it is malformed', async () => {
    const source = await failedRun();
    const path = `/tenants/${tenant.id}/runs/${source}/rerun`;
    const key = { 'idempotency-key': 'k' };
    const before = await engine.snapshot();
    assertProblem(await tenant.owner.call('POST', path, { mode: 'FULL' }), 400, 'INVALID_REQUEST');
    for (const body of [
      {},
      { mode: 'SOME' },
      { mode: 'FULL', version: 2 },
      { mode: 'FULL', acknowledge: 'bad' },
      { mode: 'FULL', acknowledge: ['bad', 'bad'] },
      { mode: 'FULL', acknowledge: ['No Node'] },
    ]) {
      assertProblem(await tenant.owner.call('POST', path, body, key), 400, 'INVALID_REQUEST');
    }
    assert.deepEqual(await engine.snapshot(), before);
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
    const source = await failedRun();
    const path = `/tenants/${tenant.id}/runs/${source}/rerun`;
    const body = { mode: 'FULL' };
    const key = { 'idempotency-key': 'k' };
    const as = (secret: string) =>
      api.send('POST', `/api/v1${path}`, { ...key, authorization: `Bearer ${secret}` }, body);
    const before = await engine.snapshot();
    assertProblem(await viewer.call('POST', path, body, key), 403, 'FORBIDDEN');
    assertProblem(await as(reader.secret), 403, 'FORBIDDEN');
    assertProblem(await api.send('POST', `/api/v1${path}`, key, body), 401, 'UNAUTHENTICATED');
    const forged = await editor.call('POST', path, body, { ...key, 'x-csrf-token': 'wrong' });
    assertProblem(forged, 403, 'CSRF_REJECTED');
    assert.deepEqual(await engine.snapshot(), before);
    assert.equal((await editor.call('POST', path, body, key)).status, 202);
    assert.equal((await as(writer.secret)).status, 202);
  });

  it('lets only admins and owners vouch for an effect', async () => {
    const { api } = engine;
    const name = randomUUID().slice(0, 8);
    const editor = await api.member(tenant.owner, tenant.id, `ve-${name}`, 'editor');
    const manager = await api.member(tenant.owner, tenant.id, `va-${name}`, 'admin');
    const token = await api.tokenFor(tenant.owner, tenant.id, ['run:read', 'run:write']);
    const source = await start([{ id: 'pay', type: 'demo.charge' }]);
    await finish('pay');
    const path = `/tenants/${tenant.id}/runs/${source}/rerun`;
    const vouched = { mode: 'FROM_FAILED', acknowledge: ['pay'] };
    const key = { 'idempotency-key': 'vouch' };
    const runs = () => admin('SELECT id FROM relay.workflow_runs WHERE rerun_of = $1', [source]);
    // An editor may ask, and learns which effect somebody must check.
    const asked = await editor.call('POST', path, { mode: 'FROM_FAILED' }, key);
    assertProblem(asked, 409, 'ACKNOWLEDGEMENT_REQUIRED');
    assertProblem(await editor.call('POST', path, vouched, key), 403, 'FORBIDDEN');
    const bearer = { ...key, authorization: `Bearer ${token.secret}` };
    assertProblem(await api.send('POST', `/api/v1${path}`, bearer, vouched), 403, 'FORBIDDEN');
    assert.deepEqual(await runs(), []);
    const denied = await admin(
      `SELECT actor_id AS actor FROM relay.audit_events
       WHERE action = 'run.rerun' AND outcome = 'DENIED' AND resource_id = $1 ORDER BY at`,
      [source],
    );
    assert.deepEqual(denied, [{ actor: editor.id }, { actor: token.id }]);
    assert.equal((await manager.call('POST', path, vouched, key)).status, 202);
    assert.equal((await runs()).length, 1);
  });

  it('does not reach another tenant, and the database checks every rule again', async () => {
    const source = await failedRun();
    const open = await start([{ id: 'a' }]);
    const paid = await start([{ id: 'pay', type: 'demo.charge' }]);
    await finish('pay');
    await engine.hideOldWork();
    const running = await start([{ id: 'a' }]);
    const stranger = await engine.tenant();
    const before = await engine.snapshot();
    for (const id of [tenant.id, stranger.id]) {
      const path = `/tenants/${id}/runs/${source}/rerun`;
      const key = { 'idempotency-key': 'k' };
      const answer = await stranger.owner.call('POST', path, { mode: 'FULL' }, key);
      assertProblem(answer, 404, 'NOT_FOUND');
    }
    assert.equal(await engine.runStatus(open), 'SUCCEEDED');
    const direct = (as: TestTenant, run: string, mode: string | null, acknowledged: unknown = []) =>
      withTenant(engine.api.pool, as.id, (client) =>
        client.query(
          `SELECT * FROM relay.rerun_run($1, 'user', $2, '{owner}', 'r', 'k',
             sha256('x'), $3, $4, $5)`,
          [as.id, as.owner.id, run, mode, acknowledged],
        ),
      );
    await assert.rejects(direct(stranger, source, 'FULL'), { code: 'RL006' });
    await assert.rejects(direct({ ...stranger, id: tenant.id }, source, 'FULL'), {
      code: 'RL003',
    });
    await assert.rejects(direct(tenant, running, 'FULL'), { code: 'RL007' });
    await assert.rejects(direct(tenant, open, 'FROM_FAILED'), { code: 'RL007' });
    await assert.rejects(direct(tenant, paid, 'FULL'), { code: 'RL008' });
    await assert.rejects(direct(tenant, paid, 'FULL', [null, 'other']), { code: 'RL008' });
    await assert.rejects(direct(tenant, source, null), { code: '22023' });
    await assert.rejects(direct(tenant, source, 'SOME'), { code: '22023' });
    await assert.rejects(direct(tenant, source, 'FULL', null), { code: '22023' });
    for (const pool of [engine.pool, engine.schedulerPool]) {
      await assert.rejects(
        withTransaction(pool, (client) =>
          client.query('SELECT * FROM relay.uncertain_tasks(gen_random_uuid(), gen_random_uuid())'),
        ),
        /permission denied/,
      );
      await assert.rejects(
        withTransaction(pool, (client) =>
          client.query(
            `SELECT * FROM relay.rerun_run(gen_random_uuid(), 'user', gen_random_uuid(), '{}', 'r',
               'k', sha256('x'), gen_random_uuid(), 'FULL', '{}')`,
          ),
        ),
        /permission denied/,
      );
    }
    assert.deepEqual(await engine.snapshot(), before);
  });
});
