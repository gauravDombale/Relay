import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, Recovery } from '@relay/application';
import { createRecoveryQueue, withTenant } from '@relay/persistence';
import { assertProblem } from '../support/api.ts';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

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

const recovery = () => createRecoveryQueue(engine.schedulerPool);
const nodesOf = (tasks: readonly ClaimedTask[]) => tasks.map(({ nodeId }) => nodeId).sort();
const retry: Recovery = {
  next: 'RETRY_WAIT',
  delayMs: 0,
  error: { code: 'TRANSIENT', message: 'try again' },
};
const wide = (count: number, more: Partial<TestNode> = {}): TestNode[] =>
  Array.from({ length: count }, (_, index) => ({ id: `n${index}`, ...more }));

async function start(nodes: readonly TestNode[], maxActiveTasks: number): Promise<string> {
  const [run] = await engine.runs(tenant, nodes, 1, {}, { maxActiveTasks });
  return run ?? assert.fail();
}
/** Nothing is held back that could run. The other checks cannot see this. */
async function assertNothingStuck(): Promise<void> {
  assert.deepEqual(await recovery().findInconsistencies(tenant.id), []);
}
const typeLimit = (of: TestTenant, type: string, maxActive: number) =>
  engine.api.database.admin(
    `INSERT INTO relay.task_type_limits VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, handler_type) DO UPDATE SET max_active = EXCLUDED.max_active`,
    [of.id, type, maxActive],
  );

describe('the limit of a run', () => {
  it('starts the next task each time that one ends, in order', async () => {
    const run = await start(wide(5), 2);
    const first = await engine.claim(worker);
    assert.deepEqual(nodesOf(first), ['n0', 'n1']);
    assert.deepEqual(await engine.claim(worker), []);
    await assertNothingStuck();
    assert.ok(first[0] && first[1]);
    await engine.succeed(worker, first[0]);
    const [third] = await engine.claim(worker);
    assert.equal(third?.nodeId, 'n2');
    await engine.fail(worker, first[1]); // A failure also makes room.
    await engine.succeed(worker, third);
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['n3', 'n4']);
    assert.equal((await engine.states(run))[first[1].nodeId], 'FAILED');
  });

  it('counts tasks that a parent, a retry or a lost worker makes ready', async () => {
    await start([{ id: 'root' }, ...wide(4, { dependsOn: ['root'] })], 2);
    const [root] = await engine.claim(worker);
    assert.ok(root);
    await engine.succeed(worker, root);
    const [a, b, ...more] = await engine.claim(worker, 10, 200);
    assert.ok(a && b);
    assert.deepEqual(more, []);
    // A task that waits for its retry gives its place to another one.
    assert.equal(await engine.queue.complete(worker, a, retry), 'ACCEPTED');
    const [c, ...none] = await engine.claim(worker);
    assert.ok(c);
    assert.deepEqual(none, []);
    assert.equal(await recovery().promoteRetries(tenant.id, 10), 1);
    assert.deepEqual(await engine.claim(worker), [], 'the retry waits for a place');
    await assertNothingStuck();
    await delay(210);
    const lost = (await recovery().expiredLeases(100)).find(({ taskId }) => taskId === b.taskId);
    assert.ok(lost);
    assert.equal(await recovery().settleExpired(lost, retry), true);
    assert.equal((await engine.claim(worker)).length, 1);
    await assertNothingStuck();
  });

  it('holds through a pause, a resume and a rerun', async () => {
    const run = await start(wide(5), 2);
    const [a, b] = await engine.claim(worker);
    assert.ok(a && b);
    await engine.control(tenant, run, 'pause');
    await engine.succeed(worker, a);
    assert.deepEqual(await engine.claim(worker), []);
    await assertNothingStuck();
    await engine.control(tenant, run, 'resume');
    assert.equal((await engine.claim(worker)).length, 1);
    await assertNothingStuck();
    await engine.cancel(tenant, run);
    await assertNothingStuck();

    const source = await start(wide(5), 2);
    const [kept] = await engine.claim(worker, 1);
    assert.ok(kept);
    await engine.succeed(worker, kept);
    await engine.cancel(tenant, source);
    const path = `/tenants/${tenant.id}/runs/${source}/rerun`;
    const key = { 'idempotency-key': 'k' };
    const answer = await tenant.owner.call('POST', path, { mode: 'FROM_FAILED' }, key);
    assert.equal(answer.status, 202);
    assert.equal((await engine.claim(worker)).length, 2, 'the kept task uses no place');
    assert.deepEqual(await engine.claim(worker), []);
    await assertNothingStuck();
  });

  it('is shown for each task that waits because of it', async () => {
    const run = await start(wide(3), 1);
    const answer = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}/tasks`);
    const { items } = answer.body as { items: { state: string; held: boolean }[] };
    assert.deepEqual(
      items.map(({ state, held }) => [state, held]),
      [
        ['READY', false],
        ['READY', true],
        ['READY', true],
      ],
    );
  });

  it('is never exceeded by many workers, and no task is forgotten', async () => {
    const graph = [
      { id: 'root' },
      ...wide(12, { dependsOn: ['root'] }),
      { id: 'end', dependsOn: wide(12).map(({ id }) => id) },
    ];
    const runs = await engine.runs(tenant, graph, 8, {}, { maxActiveTasks: 3 });
    const open = new Set(runs);
    const deadline = performance.now() + 20_000;
    const work = async (id: string): Promise<void> => {
      while (open.size > 0) {
        assert.ok(performance.now() < deadline, 'the runs did not finish');
        for (const [index, task] of (await engine.claim(id, 5)).entries()) {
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
    const disturb = async (): Promise<void> => {
      for (const run of [...runs, ...runs]) {
        await engine.control(tenant, run, 'pause');
        await engine.control(tenant, run, 'resume');
      }
    };
    await Promise.all([disturb(), ...Array.from({ length: 5 }, () => work(randomUUID()))]);
    let highest = 0;
    for (const run of runs) {
      let active = 0;
      for (const event of await engine.events(run)) {
        if (event.startsWith('TASK_STARTED')) active += 1;
        if (/^TASK_(SUCCEEDED|RETRY_SCHEDULED)/.test(event)) active -= 1;
        highest = Math.max(highest, active);
      }
    }
    assert.equal(highest, 3, 'reached, and never exceeded');
  });

  it('is also a rule of the table, and a forgotten task would be reported', async () => {
    const run = await start(wide(3), 2);
    await assert.rejects(
      engine.api.database.admin('UPDATE relay.workflow_runs SET active = 3 WHERE id = $1', [run]),
      { code: '23514' },
    );
    await engine.api.database.admin(
      'UPDATE relay.task_runs SET claimable = false WHERE run_id = $1',
      [run],
    );
    assert.deepEqual(await recovery().findInconsistencies(tenant.id), [
      { problem: 'TASKS_HELD_BACK', runId: run },
    ]);
  });
});

describe('the limit of a task type', () => {
  it('is exact over all runs and versions, however many workers compete', async () => {
    await typeLimit(tenant, 'demo.charge', 7);
    await engine.runs(tenant, [{ id: 'a', type: 'demo.charge' }], 15);
    await engine.runs(tenant, [{ id: 'a', type: 'demo.charge', handlerVersion: 2 }], 15);
    await engine.runs(tenant, [{ id: 'a' }], 4);
    const both = [
      { type: 'demo.charge', version: 1 },
      { type: 'demo.charge', version: 2 },
      { type: 'demo.extract', version: 1 },
    ];
    const claimed = await Promise.all(
      Array.from({ length: 16 }, () => engine.claim(randomUUID(), 5, 30_000, both)),
    );
    const tasks = claimed.flat();
    for (;;) {
      const more = await engine.claim(randomUUID(), 5, 30_000, both);
      if (more.length === 0) break;
      tasks.push(...more);
    }
    const count = (type: string) => tasks.filter(({ handlerType }) => handlerType === type).length;
    assert.deepEqual([count('demo.charge'), count('demo.extract')], [7, 4]);
  });

  it('gives a place back when an attempt ends, and can change at any time', async () => {
    await engine.runs(tenant, [{ id: 'a', type: 'demo.charge' }], 6);
    const running = [...(await engine.claim(worker, 3))];
    await typeLimit(tenant, 'demo.charge', 2);
    assert.deepEqual(await engine.claim(worker), []);
    const end = async () => engine.succeed(worker, running.pop() ?? assert.fail());
    await end();
    assert.deepEqual(await engine.claim(worker), [], 'two still run');
    await end();
    assert.equal((await engine.claim(worker)).length, 1);
    await engine.api.database.admin('DELETE FROM relay.task_type_limits WHERE tenant_id = $1', [
      tenant.id,
    ]);
    assert.equal((await engine.claim(worker)).length, 2);
  });

  it('does not hold back other types or other tenants', async () => {
    const other = await engine.tenant();
    await typeLimit(tenant, 'demo.charge', 1);
    await engine.runs(tenant, [{ id: 'a', type: 'demo.charge' }], 12);
    await engine.runs(tenant, [{ id: 'late' }]);
    await engine.runs(other, [{ id: 'a', type: 'demo.charge' }], 3);
    const mine = await engine.claim(worker);
    assert.deepEqual(nodesOf(mine), ['a', 'late'], 'the later task passes 11 that must wait');
    const theirs = await engine.claim(worker);
    assert.equal(theirs.length, 3);
    assert.ok(theirs.every(({ tenantId }) => tenantId === other.id));
  });
});

describe('fairness between tenants', () => {
  it('a tenant with a long queue delays the others by one turn at most (F18)', async () => {
    await engine.runs(tenant, wide(50), 6);
    const quiet: TestTenant[] = [];
    for (let index = 0; index < 5; index += 1) quiet.push(await engine.tenant());
    await engine.claim(worker);
    for (let round = 0; round < 3; round += 1) {
      for (const one of quiet) await engine.runs(one, [{ id: 'a' }]);
      const served = new Set<string>();
      for (let turn = 0; turn <= quiet.length; turn += 1) {
        const tasks = await engine.claim(worker);
        for (const task of tasks) {
          served.add(task.tenantId);
          await engine.succeed(worker, task);
        }
      }
      for (const { id } of quiet) assert.ok(served.has(id), `round ${round}`);
    }
  });

  it('tenants that must wait for a limit do not stand in front of the others', async () => {
    // More of them than a claim looks at.
    for (let index = 0; index < 10; index += 1) {
      const waiting = await engine.tenant();
      await typeLimit(waiting, 'demo.charge', 1);
      await engine.runs(waiting, [{ id: 'a', type: 'demo.charge' }], 2);
    }
    for (let index = 0; index < 10; index += 1) {
      assert.equal((await engine.claim(worker)).length, 1);
    }
    assert.deepEqual(await engine.claim(worker), []);
    // This tenant had its turn after all of them, so by age alone it would now be last.
    await engine.runs(tenant, [{ id: 'earlier' }]);
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['earlier']);
    await engine.runs(tenant, [{ id: 'mine' }]);
    assert.deepEqual(nodesOf(await engine.claim(worker)), ['mine']);
  });
});

describe('the storage limit', () => {
  const used = async (): Promise<number> => {
    const answer = await tenant.owner.call('GET', `/tenants/${tenant.id}/limits`);
    return (answer.body as { storedBytes: { used: number } }).storedBytes.used;
  };
  const allow = (bytes: number) =>
    engine.api.database.admin(
      'UPDATE relay.tenant_limits SET max_stored_bytes = $2 WHERE tenant_id = $1',
      [tenant.id, bytes],
    );
  const definition = (size: number) => ({
    schemaVersion: 1,
    nodes: [{ id: 'a', type: 'demo.extract', handlerVersion: 1, input: { x: 'x'.repeat(size) } }],
  });
  const call = (method: 'POST' | 'PATCH', path: string, body?: object, headers = {}) =>
    tenant.owner.call(method, `/tenants/${tenant.id}/${path}`, body, headers);

  it('counts definitions, runs, outputs and kept outputs', async () => {
    assert.equal(await used(), 0);
    const [run] = await engine.runs(tenant, [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    const started = await used();
    assert.ok(started > 2 * 4_096);
    const [task] = await engine.claim(worker);
    assert.ok(task && run);
    const output = { text: 'x'.repeat(10_000) };
    await engine.queue.complete(worker, task, { next: 'SUCCEEDED', output });
    assert.ok((await used()) >= started + 10_000);
    await engine.cancel(tenant, run);
    const ended = await used();
    const key = { 'idempotency-key': 'k' };
    const answer = await call('POST', `runs/${run}/rerun`, { mode: 'FROM_FAILED' }, key);
    assert.equal(answer.status, 202);
    assert.ok((await used()) >= ended + 2 * 4_096 + 10_000, 'the kept output is a copy');
  });

  it('refuses new runs and larger definitions, and never a result', async () => {
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.ok(run);
    const { rows } = await engine.api.database.admin(
      'SELECT workflow_id AS id FROM relay.workflow_runs WHERE id = $1',
      [run],
    );
    const workflow = `workflows/${String(rows[0]?.['id'])}`;
    const large = await call(
      'PATCH',
      `${workflow}/draft`,
      { definition: definition(5_000) },
      {
        'if-match': '"1"',
      },
    );
    assert.equal(large.status, 200, JSON.stringify(large.body));
    await allow(await used());

    const before = await used();
    const key = { 'idempotency-key': 'new' };
    for (const refused of [
      await call('POST', `${workflow}/runs`, {}, key),
      await call('POST', 'workflows', { name: 'More' }),
      await call(
        'PATCH',
        `${workflow}/draft`,
        { definition: definition(5_001) },
        {
          'if-match': '"2"',
        },
      ),
      await call('POST', `${workflow}/publish`, undefined, { 'if-match': '"2"' }),
    ]) {
      assertProblem(refused, 409, 'STORAGE_LIMIT_REACHED');
      assert.equal(refused.headers['retry-after'], undefined);
    }
    assert.equal(await used(), before, 'a refused change is not counted');

    const [task] = await engine.claim(worker);
    assert.ok(task);
    assert.equal(await engine.succeed(worker, task), 'ACCEPTED');
    assert.equal(await engine.runStatus(run), 'SUCCEEDED');
    const over = await used();
    assert.ok(over > before);
    // Making room is always possible, also if it is not enough to get below the limit.
    const smaller = { definition: definition(4_999) };
    const saved = await call('PATCH', `${workflow}/draft`, smaller, { 'if-match': '"2"' });
    assert.equal(saved.status, 200);
    assert.equal(await used(), over - 1);
    assert.ok(over - 1 > before);
  });

  it('is exact when many runs start at once, and repeats still get their answer', async () => {
    const [first] = await engine.runs(tenant, [{ id: 'a' }]);
    const { rows } = await engine.api.database.admin(
      'SELECT workflow_id AS id FROM relay.workflow_runs WHERE id = $1',
      [first],
    );
    const path = `workflows/${String(rows[0]?.['id'])}/runs`;
    await allow((await used()) + 3 * (4_096 + 2)); // Each run stores one task and the input {}.
    const send = (index: number) => call('POST', path, {}, { 'idempotency-key': `k${index}` });
    const answers = await Promise.all(Array.from({ length: 10 }, (_, index) => send(index)));
    const accepted = answers.flatMap(({ status }, index) => (status === 202 ? [index] : []));
    assert.equal(accepted.length, 3);
    for (const { status } of answers) assert.ok(status === 202 || status === 409);
    for (const index of accepted) {
      assert.equal((await send(index)).headers['idempotency-replayed'], 'true');
    }
  });

  it('counts exactly when definitions are saved at the same time', async () => {
    const create = (index: number) =>
      call('POST', 'workflows', { name: `W${index}`, definition: definition(index * 100) });
    const answers = await Promise.all(Array.from({ length: 12 }, (_, index) => create(index)));
    for (const { status } of answers) assert.equal(status, 201);
  });
});

describe('the limit of the whole system', () => {
  const setLimit = (tasks: number) =>
    engine.api.database.admin('UPDATE relay.system_limits SET max_ready_tasks = $1', [tasks]);

  it('refuses new runs of every tenant with 503, until work was taken', async () => {
    // Work that earlier tests left behind counts too.
    const { rows } = await engine.api.database.admin(
      'SELECT sum(ready_tasks)::integer AS ready FROM relay.tenant_runtime',
    );
    const ready = Number(rows[0]?.['ready']);
    const quiet = await engine.tenant();
    const [first] = await engine.runs(quiet, [{ id: 'a' }]);
    const found = await engine.api.database.admin(
      'SELECT workflow_id AS id FROM relay.workflow_runs WHERE id = $1',
      [first],
    );
    const path = `/tenants/${quiet.id}/workflows/${String(found.rows[0]?.['id'])}/runs`;
    const send = (key: string) => quiet.owner.call('POST', path, {}, { 'idempotency-key': key });
    try {
      await engine.runs(tenant, [{ id: 'a' }], 3);
      await setLimit(ready + 5);
      assert.equal((await send('one')).status, 202);
      const refused = await send('two');
      assertProblem(refused, 503, 'TEMPORARILY_UNAVAILABLE');
      assert.equal(refused.headers['retry-after'], '1');
      assert.equal((await send('one')).headers['idempotency-replayed'], 'true');
      assert.ok((await engine.claim(worker)).length > 0);
      assert.equal((await send('two')).status, 202, 'a refused key can be used again');
    } finally {
      await setLimit(100_000);
    }
  });

  it('cannot be read or changed by a tenant', async () => {
    for (const statement of [
      'SELECT * FROM relay.system_limits',
      'UPDATE relay.system_limits SET max_ready_tasks = 1',
      'UPDATE relay.tenant_limits SET max_stored_bytes = 1',
    ]) {
      await assert.rejects(
        withTenant(engine.api.pool, tenant.id, (client) => client.query(statement)),
        { code: '42501' },
      );
    }
  });
});

describe('the limits API', () => {
  const path = () => `/tenants/${tenant.id}/limits`;
  const type = (name = 'demo.charge') => `${path()}/task-types/${name}`;

  it('shows limits with their use, and lets owners limit a type', async () => {
    const { owner } = tenant;
    assert.equal((await owner.call('PUT', type(), { maxActive: 3 })).status, 204);
    assert.equal((await owner.call('PUT', type(), { maxActive: 2 })).status, 204);
    await engine.runs(tenant, [{ id: 'a', type: 'demo.charge' }], 5);
    assert.equal((await engine.claim(worker)).length, 2);
    const viewer = await engine.api.member(owner, tenant.id, `v-${randomUUID()}`, 'viewer');
    const answer = await viewer.call('GET', path());
    assert.equal(answer.status, 200);
    assert.partialDeepStrictEqual(answer.body, {
      activeTasks: { limit: 50, used: 2 },
      openRuns: { limit: 1_000, used: 5 },
      readyTasks: { limit: 10_000, used: 3 },
      storedBytes: { limit: 5 * 1024 ** 3 },
      taskTypes: [{ type: 'demo.charge', limit: 2, used: 2 }],
    });
    assert.equal((await owner.call('DELETE', type())).status, 204);
    assertProblem(await owner.call('DELETE', type()), 404, 'NOT_FOUND');
    const audited = await engine.api.database.admin(
      `SELECT action, resource_id, details FROM relay.audit_events
       WHERE tenant_id = $1 AND action LIKE 'limit.%' ORDER BY at`,
      [tenant.id],
    );
    const entry = { action: 'limit.task_type.put', resource_id: 'demo.charge' };
    assert.deepEqual(audited.rows, [
      { ...entry, details: { maxActive: 3 } },
      { ...entry, details: { maxActive: 2 } },
      { ...entry, action: 'limit.task_type.remove', details: {} },
    ]);
  });

  it('refuses everyone else, and values that make no sense', async () => {
    const { owner } = tenant;
    const name = randomUUID().slice(0, 8);
    const admin = await engine.api.member(owner, tenant.id, `a-${name}`, 'admin');
    const stranger = await engine.tenant();
    const body = { maxActive: 1 };
    assertProblem(await admin.call('PUT', type(), body), 403, 'FORBIDDEN');
    assertProblem(await admin.call('DELETE', type()), 403, 'FORBIDDEN');
    assertProblem(await stranger.owner.call('PUT', type(), body), 404, 'NOT_FOUND');
    assertProblem(await stranger.owner.call('GET', path()), 404, 'NOT_FOUND');
    assertProblem(await owner.call('PUT', type('demo.unknown'), body), 404, 'NOT_FOUND');
    for (const maxActive of [0, 10_001, 1.5, 'many']) {
      assertProblem(await owner.call('PUT', type(), { maxActive }), 400, 'INVALID_REQUEST');
    }
    assertProblem(await owner.call('PUT', type('No%20Type'), body), 400, 'INVALID_REQUEST');
    await assert.rejects(
      withTenant(engine.api.pool, stranger.id, (client) =>
        client.query("INSERT INTO relay.task_type_limits VALUES ($1, 'demo.charge', 1)", [
          tenant.id,
        ]),
      ),
      { code: '42501' },
    );
    const stored = await engine.api.database.admin(
      'SELECT 1 FROM relay.task_type_limits WHERE tenant_id = $1',
      [tenant.id],
    );
    assert.deepEqual(stored.rows, []);
  });
});
