import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ClaimedTask } from '@relay/application';
import { createRecoveryQueue, withTenant } from '@relay/persistence';
import { assertProblem } from '../support/api.ts';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

interface Item extends Record<string, unknown> {
  readonly id: string;
}
interface EventPage {
  readonly items: { readonly seq: string; readonly type: string }[];
  readonly nextAfter: string;
  readonly hasMore: boolean;
}

let engine: TestEngine;
let tenant: TestTenant;
let base: string;
const worker = randomUUID();

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  tenant = await engine.tenant();
  base = `/tenants/${tenant.id}`;
});

async function read<T>(path: string): Promise<T> {
  const answer = await tenant.owner.call('GET', `${base}${path}`);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body as T;
}
const tasksOf = async (run: string) => (await read<{ items: Item[] }>(`/runs/${run}/tasks`)).items;
async function startRun(nodes: readonly TestNode[]): Promise<string> {
  const [run] = await engine.runs(tenant, nodes);
  return run ?? assert.fail();
}
async function claimOne(): Promise<ClaimedTask> {
  const [task] = await engine.claim(worker, 1);
  return task ?? assert.fail('nothing to claim');
}
const pair: TestNode[] = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }];

describe('the list of failed tasks', () => {
  type FailedPage = { readonly items: Item[]; readonly nextCursor: string | null };
  const failed = async () => (await read<FailedPage>('/failed-tasks')).items;

  it('shows what failed for good and why, and nothing else', async () => {
    const run = await startRun([
      { id: 'permanent' },
      { id: 'exhausted', maxAttempts: 1 },
      { id: 'payment', type: 'demo.charge' },
      { id: 'retried', maxAttempts: 2 },
      { id: 'fine' },
      { id: 'running' },
      { id: 'skipped', dependsOn: ['permanent'] },
    ]);
    const byNode = new Map((await engine.claim(worker)).map((task) => [task.nodeId, task]));
    const task = (node: string) => byNode.get(node) ?? assert.fail(node);
    const error = { code: 'TRANSIENT', message: 'busy' } as const;
    const retry = { next: 'RETRY_WAIT', delayMs: 60_000, error } as const;
    await engine.succeed(worker, task('fine'));
    for (const node of ['retried', 'exhausted', 'payment']) {
      await engine.queue.complete(worker, task(node), retry);
    }
    await engine.fail(worker, task('permanent'));
    const [shown] = (await read<{ items: Item[] }>('/runs')).items;
    const common = { runId: run, workflowId: shown?.['workflowId'], workflowName: 'Test' };
    const items = await failed();
    assert.partialDeepStrictEqual(items, [
      { ...common, nodeId: 'permanent', version: 1, error: { code: 'PERMANENT', message: 'no' } },
      { ...common, nodeId: 'payment', error: { code: 'REVIEW_REQUIRED', message: 'busy' } },
      { ...common, nodeId: 'exhausted', attempts: 1, maxAttempts: 1, error },
    ]);
    assert.equal(items.length, 3);
    const states = await engine.states(run);
    assert.deepEqual(
      [states['retried'], states['running'], states['skipped']],
      ['RETRY_WAIT', 'RUNNING', 'SKIPPED'],
    );
    // The same facts as in the run itself.
    const inRun = (await tasksOf(run)).find(({ nodeId }) => nodeId === 'payment');
    assert.partialDeepStrictEqual(items[1], {
      id: inRun?.id,
      error: inRun?.['error'],
      failedAt: inRun?.['finishedAt'],
      effectClass: 'NON_IDEMPOTENT',
      handlerType: 'demo.charge',
    });
  });

  it('leaves out tasks that were cancelled, and keeps those that a rerun repeats', async () => {
    const [cancelled, broken] = [await startRun(pair), await startRun([{ id: 'a' }])];
    await engine.cancel(tenant, cancelled);
    await engine.fail(worker, await claimOne());
    const key = { 'idempotency-key': randomUUID() };
    const body = { mode: 'FROM_FAILED' };
    const rerun = await tenant.owner.call('POST', `${base}/runs/${broken}/rerun`, body, key);
    assert.equal(rerun.status, 202);
    await engine.succeed(worker, await claimOne());
    assert.partialDeepStrictEqual(await failed(), [{ runId: broken, nodeId: 'a' }]);
    assert.equal((await failed()).length, 1);
  });

  it('returns every failure once, although more tasks fail while a client reads', async () => {
    const runs = await engine.runs(tenant, [{ id: 'a' }], 9);
    const tasks = await engine.claim(worker);
    assert.equal(tasks.length, 9);
    for (const task of tasks.slice(0, 7)) await engine.fail(worker, task);
    // The same time to the microsecond, so that only the ID tells them apart.
    await engine.api.database.admin(
      `UPDATE relay.task_runs SET finished_at = '2026-01-01T00:00:00.123456Z'
       WHERE run_id = ANY ($1) AND state = 'FAILED'`,
      [runs],
    );
    const seen: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages += 1) {
      assert.ok(pages < 10);
      const next: string = cursor === '' ? '' : `&cursor=${cursor}`;
      const page: FailedPage = await read(`/failed-tasks?limit=3${next}`);
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
      const late = tasks[7 + pages];
      if (late !== undefined) await engine.fail(worker, late);
    }
    const expected = tasks.slice(0, 7).map(({ taskId }) => taskId);
    assert.deepEqual(seen.sort(), expected.sort());
    assert.equal((await failed()).length, 9);
    for (const query of ['limit=0', 'limit=101', 'cursor=nonsense', 'state=READY']) {
      const refused = await tenant.owner.call('GET', `${base}/failed-tasks?${query}`);
      assert.ok([400, 422].includes(refused.status), query);
    }
  });

  it('shows nothing of another tenant', async () => {
    await startRun([{ id: 'a' }]);
    await engine.fail(worker, await claimOne());
    assert.equal((await failed()).length, 1);
    const stranger = await engine.tenant();
    const own = await stranger.owner.call('GET', `/tenants/${stranger.id}/failed-tasks`);
    assert.deepEqual(own.body, { items: [], nextCursor: null });
    const foreign = await stranger.owner.call('GET', `${base}/failed-tasks`);
    assertProblem(foreign, 404, 'NOT_FOUND');
  });
});

describe('the list of runs', () => {
  it('returns every run once, although new ones start while a client reads', async () => {
    const expected = await engine.runs(tenant, [{ id: 'a' }], 7);
    await engine.api.database.admin(
      "UPDATE relay.workflow_runs SET created_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY ($1)",
      [expected.slice(0, 5)],
    );
    const seen: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages += 1) {
      assert.ok(pages < 10, 'the cursor does not advance');
      const page: { items: Item[]; nextCursor: string | null } = await read(
        `/runs?limit=2${cursor && `&cursor=${cursor}`}`,
      );
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
      await engine.runs(tenant, [{ id: 'later' }]);
    }
    assert.deepEqual(seen.toSorted(), expected.toSorted());
  });

  it('leaves out the inputs, and refuses invalid limits and cursors', async () => {
    await engine.runs(tenant, [{ id: 'a' }], 1, { secret: 'canary-44' });
    const page = await read<{ items: Item[] }>('/runs');
    assert.partialDeepStrictEqual(page.items, [
      { workflowName: 'Test', status: 'QUEUED', total: 1, unfinished: 1 },
    ]);
    assert.ok(!JSON.stringify(page).includes('canary-44'));
    const { owner } = tenant;
    assertProblem(await owner.call('GET', `${base}/runs?limit=101`), 400, 'INVALID_REQUEST');
    assertProblem(await owner.call('GET', `${base}/runs?status=x`), 400, 'INVALID_REQUEST');
    assertProblem(await owner.call('GET', `${base}/runs?cursor=eA`), 422, 'INVALID_INPUT');
  });
});

describe('the search for runs', () => {
  type RunPage = { readonly items: Item[]; readonly nextCursor: string | null };
  const found = async (query: string) =>
    (await read<RunPage>(`/runs?${query}`)).items.map(({ id }) => id).sort();

  it('finds runs by each status, and all that have not ended', async () => {
    const nodes = [{ id: 'a' }];
    const start = async () => startRun(nodes);
    const next = async (run: string) => {
      const task = await claimOne();
      assert.equal(task.runId, run);
      return task;
    };
    const succeeded = await start();
    await engine.succeed(worker, await next(succeeded));
    const failed = await start();
    await engine.fail(worker, await next(failed));
    const cancelling = await start();
    await next(cancelling);
    await engine.cancel(tenant, cancelling);
    const running = await start();
    await next(running);
    const cancelled = await start();
    await engine.cancel(tenant, cancelled);
    const paused = await start();
    assert.equal((await engine.control(tenant, paused, 'pause')).status, 200);
    const queued = await start();

    const byStatus = { succeeded, failed, cancelling, running, cancelled, paused, queued };
    for (const [status, run] of Object.entries(byStatus)) {
      assert.equal((await engine.runStatus(run)).toLowerCase(), status);
      assert.deepEqual(await found(`status=${status.toUpperCase()}`), [run], status);
    }
    assert.deepEqual(await found('status=OPEN'), [cancelling, running, paused, queued].sort());
    assert.equal((await found('')).length, 7);
  });

  it('finds the runs of one workflow, and those of a time with its first moment only', async () => {
    const [first, second] = [
      await engine.runs(tenant, [{ id: 'a' }], 3),
      await engine.runs(tenant, [{ id: 'a' }], 2),
    ];
    const times = ['2026-03-01T00:00:00.000000Z', '2026-03-01T23:59:59.999999Z', '2026-03-02'];
    for (const [index, time] of times.entries()) {
      await engine.api.database.admin(
        'UPDATE relay.workflow_runs SET created_at = $2::timestamptz WHERE id = $1',
        [first[index], time.length === 10 ? `${time}T00:00:00Z` : time],
      );
    }
    const workflow = String((await read<Item>(`/runs/${first[0] ?? ''}`))['workflowId']);
    assert.deepEqual(await found(`workflowId=${workflow}`), first.toSorted());
    const day = 'createdFrom=2026-03-01T00:00:00Z&createdBefore=2026-03-02T00:00:00Z';
    assert.deepEqual(await found(day), first.slice(0, 2).sort());
    assert.deepEqual(await found('createdBefore=2026-03-01T00:00:00.000001Z'), [first[0]]);
    assert.deepEqual(await found('createdFrom=2026-03-02T00:00:00.000001Z'), second.toSorted());
    assert.deepEqual(await found(`${day}&workflowId=${workflow}&status=FAILED`), []);
    assert.equal((await found(`${day}&workflowId=${workflow}&status=QUEUED`)).length, 2);
  });

  it('keeps to the search on every page', async () => {
    const wanted = await engine.runs(tenant, [{ id: 'a' }], 5);
    const others = await engine.runs(tenant, [{ id: 'a' }], 5);
    // The same time, so that both kinds are mixed and only the ID orders them.
    await engine.api.database.admin(
      "UPDATE relay.workflow_runs SET created_at = '2026-01-01T00:00:00.5Z' WHERE id = ANY ($1)",
      [[...wanted, ...others]],
    );
    const workflow = String((await read<Item>(`/runs/${wanted[0] ?? ''}`))['workflowId']);
    const seen: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages += 1) {
      assert.ok(pages < 5, 'the cursor does not advance');
      const page: RunPage = await read(
        `/runs?status=OPEN&workflowId=${workflow}&limit=2${cursor && `&cursor=${cursor}`}`,
      );
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    }
    assert.deepEqual(seen.toSorted(), wanted.toSorted());
  });

  it('refuses what is not a status, a workflow or a time that exists', async () => {
    const refusals: [query: string, status: number, code: string][] = [
      ['status=queued', 400, 'INVALID_REQUEST'],
      ['status=OPEN&status=FAILED', 400, 'INVALID_REQUEST'],
      ['workflowId=1', 400, 'INVALID_REQUEST'],
      ['createdFrom=2026-01-01', 400, 'INVALID_REQUEST'],
      ['createdFrom=2026-01-01T00:00:00%2B02:00', 400, 'INVALID_REQUEST'],
      ['createdFrom=2026-02-31T00:00:00Z', 422, 'INVALID_INPUT'],
      ['createdBefore=2026-01-01T25:00:00Z', 422, 'INVALID_INPUT'],
      ['createdBefore=0000-01-01T00:00:00Z', 422, 'INVALID_INPUT'],
    ];
    for (const [query, status, code] of refusals) {
      assertProblem(await tenant.owner.call('GET', `${base}/runs?${query}`), status, code);
    }
  });

  it('finds nothing of another tenant, also with the ID of its workflow', async () => {
    const run = await startRun([{ id: 'a' }]);
    const workflow = String((await read<Item>(`/runs/${run}`))['workflowId']);
    const stranger = await engine.tenant();
    for (const query of [`workflowId=${workflow}`, 'status=QUEUED', 'status=OPEN']) {
      const own = await stranger.owner.call('GET', `/tenants/${stranger.id}/runs?${query}`);
      assert.deepEqual(own.body, { items: [], nextCursor: null }, query);
    }
  });
});

describe('tasks and attempts', () => {
  it('show progress, results and failures', async () => {
    const run = await startRun(pair);
    const [a, b] = await tasksOf(run);
    assert.ok(a && b);
    assert.partialDeepStrictEqual(a, { runId: run, nodeId: 'a', state: 'READY', attempts: 0 });
    assert.partialDeepStrictEqual(b, { nodeId: 'b', state: 'BLOCKED', error: null, retryAt: null });
    assert.deepEqual(await read(`/tasks/${a.id}/attempts`), { items: [] });

    await engine.queue.complete(worker, await claimOne(), {
      next: 'RETRY_WAIT',
      delayMs: 0,
      error: { code: 'TRANSIENT', message: 'try again', effectNotPerformed: true },
    });
    const waiting = (await tasksOf(run))[0];
    assert.match(String(waiting?.['retryAt']), /^\d{4}-.*\.\d{6}Z$/);
    assert.deepEqual(waiting?.['error'], { code: 'TRANSIENT', message: 'try again' });

    await createRecoveryQueue(engine.schedulerPool).promoteRetries(tenant.id, 10);
    const second = await claimOne();
    const during = await read<{ items: Item[] }>(`/tasks/${a.id}/attempts`);
    assert.partialDeepStrictEqual(during.items, [
      { attempt: 1, outcome: 'FAILED', error: { code: 'TRANSIENT' }, workerId: worker },
      { attempt: 2, outcome: null, error: null, finishedAt: null },
    ]);
    await engine.succeed(worker, second);
    assert.partialDeepStrictEqual(await read(`/tasks/${a.id}`), {
      state: 'SUCCEEDED',
      attempts: 2,
      retryAt: null,
      error: null,
      output: { from: 'a' },
    });
    const [done] = await tasksOf(run);
    assert.ok(done && !('output' in done), 'outputs can be large, so the list leaves them out');
  });
});

describe('events', () => {
  it('reach a client that polls during the run, in order and exactly once', async () => {
    const run = await startRun(pair);
    const seen: EventPage['items'] = [];
    let after = '0';
    let finished = false;
    const poll = async (): Promise<void> => {
      for (;;) {
        const last = finished; // Read once more after the end.
        const page = await read<EventPage>(`/runs/${run}/events?limit=2&after=${after}`);
        seen.push(...page.items);
        after = page.nextAfter;
        if (last && !page.hasMore) return;
      }
    };
    const work = async (): Promise<void> => {
      try {
        await engine.succeed(worker, await claimOne());
        await engine.succeed(worker, await claimOne());
      } finally {
        finished = true;
      }
    };
    await Promise.all([poll(), work()]);
    assert.deepEqual(
      seen.map(({ seq }) => seq),
      seen.map((_, index) => String(index + 1)),
    );
    assert.deepEqual(
      seen.map(({ type }) => type),
      [
        'RUN_CREATED',
        'RUN_STARTED',
        'TASK_STARTED',
        'TASK_SUCCEEDED',
        'TASK_READY',
        'TASK_STARTED',
        'TASK_SUCCEEDED',
        'RUN_SUCCEEDED',
      ],
    );
    assert.deepEqual(await read(`/runs/${run}/events?after=${after}`), {
      items: [],
      nextAfter: after,
      hasMore: false,
    });
  });

  it('refuse an invalid position', async () => {
    const run = await startRun(pair);
    for (const after of ['-1', '01', 'x', '1.5', '9223372036854775808', '']) {
      const answer = await tenant.owner.call('GET', `${base}/runs/${run}/events?after=${after}`);
      assertProblem(answer, 400, 'INVALID_REQUEST');
    }
  });
});

describe('access', () => {
  const paths = (run: string, task: string) => [
    `/runs/${run}/tasks`,
    `/runs/${run}/events`,
    `/tasks/${task}`,
    `/tasks/${task}/attempts`,
  ];

  it('is given to viewers, and to tokens with the scope to read runs', async () => {
    const run = await startRun(pair);
    const task = (await tasksOf(run))[0]?.id ?? assert.fail();
    const { api } = engine;
    const viewer = await api.member(tenant.owner, tenant.id, `v-${worker.slice(0, 8)}`, 'viewer');
    const reader = await api.tokenFor(tenant.owner, tenant.id, ['run:read']);
    const other = await api.tokenFor(tenant.owner, tenant.id, ['workflow:read', 'run:write']);
    for (const path of ['/runs', '/failed-tasks', '/workers', ...paths(run, task)]) {
      assert.equal((await viewer.call('GET', `${base}${path}`)).status, 200, path);
      const url = `/api/v1${base}${path}`;
      const as = (secret: string) => api.send('GET', url, { authorization: `Bearer ${secret}` });
      assert.equal((await as(reader.secret)).status, 200, path);
      assertProblem(await as(other.secret), 403, 'FORBIDDEN');
      assertProblem(await api.send('GET', url, {}), 401, 'UNAUTHENTICATED');
    }
  });

  it('does not reach another tenant, whichever tenant is in the URL', async () => {
    const run = await startRun(pair);
    const first = await claimOne();
    const stranger = await engine.tenant();
    const missing = randomUUID();
    for (const id of [tenant.id, stranger.id]) {
      for (const path of paths(run, first.taskId)) {
        const answer = await stranger.owner.call('GET', `/tenants/${id}${path}`);
        assertProblem(answer, 404, 'NOT_FOUND');
        assert.ok(!JSON.stringify(answer.body).includes(first.taskId));
      }
    }
    for (const path of ['runs', 'runs?status=OPEN', 'workers']) {
      assertProblem(await stranger.owner.call('GET', `${base}/${path}`), 404, 'NOT_FOUND');
    }
    const own = await stranger.owner.call('GET', `/tenants/${stranger.id}/runs`);
    assert.deepEqual(own.body, { items: [], nextCursor: null });
    // An unknown ID gives the same answer as a foreign one.
    for (const path of paths(missing, missing)) {
      assertProblem(await tenant.owner.call('GET', `${base}${path}`), 404, 'NOT_FOUND');
    }
    // The same at the database, without any WHERE clause.
    await withTenant(engine.api.pool, stranger.id, async (client) => {
      for (const table of ['workflow_runs', 'task_runs', 'task_attempts', 'run_events']) {
        assert.equal((await client.query(`SELECT 1 FROM relay.${table}`)).rowCount, 0, table);
      }
    });
  });
});
