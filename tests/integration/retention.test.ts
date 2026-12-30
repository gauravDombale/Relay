import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  createRecoveryQueue,
  createRetention,
  createScheduleQueue,
  withTenant,
} from '@relay/persistence';
import { inBatches, Scheduler } from '@relay/scheduler/scheduler';
import { createLogger, Metrics } from '@relay/telemetry';
import { assertProblem, field } from '../support/api.ts';
import { quiet, TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';

let engine: TestEngine;
let tenant: TestTenant;
const worker = randomUUID();
const limits = { runDays: 30, auditDays: 365 };
const store = () => createRetention(engine.schedulerPool);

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

const newScheduler = (logger = quiet, metrics = new Metrics()): Scheduler =>
  new Scheduler({
    queue: createRecoveryQueue(engine.schedulerPool),
    schedules: createScheduleQueue(engine.schedulerPool),
    logger,
    metrics,
    sweepMs: 50,
    reconcileMs: 50,
    ...engine.retention(),
  });

const admin = async (query: string, values?: unknown[]) =>
  (await engine.api.database.admin(query, values)).rows;

/** Moves runs into the past, although nothing may change a finished run. */
async function age(runs: readonly string[], days: number): Promise<void> {
  const ids = runs.map((run) => `'${run}'`).join(', ');
  await admin(`BEGIN;
    SET LOCAL session_replication_role = replica;
    UPDATE relay.workflow_runs SET created_at = created_at - interval '${days} days',
      finished_at = finished_at - interval '${days} days' WHERE id IN (${ids});
    UPDATE relay.idempotency_keys SET expires_at = expires_at - interval '${days} days'
      WHERE run_id IN (${ids});
    COMMIT`);
}

const pair: TestNode[] = [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }];

/** Claims and finishes everything that is ready, until nothing is left. */
async function work(finish: 'succeed' | 'fail' = 'succeed'): Promise<number> {
  let done = 0;
  for (;;) {
    const tasks = await engine.claim(worker, 10);
    if (tasks.length === 0) return done;
    for (const task of tasks) assert.equal(await engine[finish](worker, task), 'ACCEPTED');
    done += tasks.length;
  }
}

async function finished(count = 1, owner = tenant, nodes = pair): Promise<string[]> {
  const runs = await engine.runs(owner, nodes, count, { text: 'x'.repeat(100) });
  await work();
  return runs;
}

const usedBytes = async (id = tenant.id): Promise<number> =>
  Number(
    (await admin('SELECT run_bytes FROM relay.tenant_runtime WHERE tenant_id = $1', [id]))[0]?.[
      'run_bytes'
    ],
  );

/** How many rows each table still has for these runs. */
async function rowsOf(runs: readonly string[]): Promise<Record<string, number>> {
  const tables = ['task_runs', 'task_edges', 'task_attempts', 'run_events', 'idempotency_keys'];
  const counts = tables.map(
    (table) => `(SELECT count(*) FROM relay.${table} t WHERE t.run_id = ANY ($1))::integer
      AS ${table}`,
  );
  const [row] = await admin(
    `SELECT (SELECT count(*) FROM relay.workflow_runs r WHERE r.id = ANY ($1))::integer
      AS workflow_runs, ${counts.join(', ')}`,
    [runs],
  );
  return Object.fromEntries(
    Object.entries(row ?? assert.fail()).map(([name, value]) => [name, Number(value)]),
  );
}
const nothing = {
  workflow_runs: 0,
  task_runs: 0,
  task_edges: 0,
  task_attempts: 0,
  run_events: 0,
  idempotency_keys: 0,
};

describe('old runs', () => {
  it('are removed with everything that belongs to them, and only they are', async () => {
    const old = await finished(2);
    const oldBytes = await usedBytes();
    const young = await finished(1);
    const other = await engine.tenant();
    const foreign = await finished(1, other);
    const [open = assert.fail()] = await engine.runs(tenant, pair);
    await age(old, 31);
    await age(young, 29);
    await admin(
      `UPDATE relay.workflow_runs SET created_at = created_at - interval '400 days' WHERE id = $1`,
      [open],
    );
    const [kept, bytes, foreignBytes] = [
      await rowsOf([...young, open, ...foreign]),
      await usedBytes(),
      await usedBytes(other.id),
    ];
    const found = await store().oldRuns(limits, 1_000);
    assert.deepEqual(found.map(({ runId }) => runId).sort(), [...old].sort());

    await newScheduler().purge();

    assert.deepEqual(await rowsOf(old), nothing);
    // The young run stays, but the key that started it has expired long ago.
    const keys = (kept['idempotency_keys'] ?? 0) - young.length;
    const expected = { ...kept, idempotency_keys: keys };
    assert.deepEqual(await rowsOf([...young, open, ...foreign]), expected);
    assert.equal(await usedBytes(), bytes - oldBytes);
    assert.equal(await usedBytes(other.id), foreignBytes);
    const base = `/tenants/${tenant.id}/runs`;
    assertProblem(await tenant.owner.call('GET', `${base}/${old[0] ?? ''}`), 404, 'NOT_FOUND');
    assert.equal((await tenant.owner.call('GET', `${base}/${young[0] ?? ''}`)).status, 200);
    // The open run still works.
    assert.equal(await work(), 2);
    assert.equal(await engine.runStatus(open), 'SUCCEEDED');
  });

  it('leave an entry in the audit log of their workspace', async () => {
    const runs = await finished(2);
    await age(runs, 31);
    const before = await usedBytes();
    await newScheduler().purge();
    const { body } = await tenant.owner.call('GET', `/tenants/${tenant.id}/audit-events`);
    assert.ok(typeof body === 'object' && body !== null && 'items' in body);
    assert.ok(Array.isArray(body.items));
    const entry: unknown = body.items.find(
      (item: unknown) => field(item, 'action') === 'run.purge',
    );
    assert.partialDeepStrictEqual(entry, {
      actorKind: 'system',
      actorId: null,
      outcome: 'ALLOWED',
      details: { olderThanDays: 30, runs: 2, bytes: before, runIds: [...runs].sort() },
    });
  });

  it('give a workspace that is full its storage back', async () => {
    const runs = await finished(1);
    await admin('UPDATE relay.tenant_limits SET max_stored_bytes = 1000 WHERE tenant_id = $1', [
      tenant.id,
    ]);
    const [version] = await admin(
      'SELECT workflow_id FROM relay.workflow_runs WHERE id = $1',
      runs,
    );
    const start = () =>
      tenant.owner.call(
        'POST',
        `/tenants/${tenant.id}/workflows/${String(version?.['workflow_id'])}/runs`,
        { input: {} },
        { 'idempotency-key': randomUUID() },
      );
    assertProblem(await start(), 409, 'STORAGE_LIMIT_REACHED');
    await age(runs, 31);
    await newScheduler().purge();
    assert.equal(await usedBytes(), 0);
    await admin('UPDATE relay.tenant_limits SET max_stored_bytes = 100000 WHERE tenant_id = $1', [
      tenant.id,
    ]);
    assert.equal((await start()).status, 202);
  });

  it('may have failed or been cancelled, and a later rerun of one stays', async () => {
    const [source = assert.fail()] = await engine.runs(tenant, pair);
    const [first = assert.fail()] = await engine.claim(worker, 1);
    await engine.succeed(worker, first);
    await work('fail');
    const [cancelled = assert.fail()] = await engine.runs(tenant, pair);
    await engine.cancel(tenant, cancelled);
    const again = await tenant.owner.call(
      'POST',
      `/tenants/${tenant.id}/runs/${source}/rerun`,
      { mode: 'FROM_FAILED' },
      { 'idempotency-key': randomUUID() },
    );
    assert.equal(again.status, 202, JSON.stringify(again.body));
    const rerun = field(again.body, 'id');
    await age([source, cancelled], 31);
    await newScheduler().purge();
    assert.deepEqual(await rowsOf([source, cancelled]), nothing);
    assert.equal(await work(), 1);
    assert.equal(await engine.runStatus(rerun), 'SUCCEEDED');
  });

  it('are checked again by the database, whatever list it is given', async () => {
    const young = await finished(1);
    await age(young, 29);
    const other = await engine.tenant();
    const foreign = await finished(1, other);
    const [open = assert.fail()] = await engine.runs(tenant, pair);
    await age(foreign, 31);
    const before = await engine.snapshot();
    const listed = [...young, open, ...foreign, randomUUID()];
    assert.deepEqual(await store().purgeRuns(tenant.id, listed, limits), {
      runs: 0,
      tasks: 0,
      bytes: 0,
    });
    assert.deepEqual(await engine.snapshot(), before);
    for (const runDays of [0, -1]) {
      await assert.rejects(store().purgeRuns(tenant.id, young, { ...limits, runDays }));
      await assert.rejects(store().purgeExpired({ ...limits, runDays }, 10));
    }
    await assert.rejects(store().purgeExpired({ ...limits, auditDays: 29 }, 10));
    assert.deepEqual(await engine.snapshot(), before);
    await newScheduler().purge(); // Leaves nothing for the next test.
  });
});

describe('removing runs while others work', () => {
  const key = 'the-same-key-as-before';
  async function startWithKey(): Promise<{ old: string; again: () => Promise<string> }> {
    const [template = assert.fail()] = await finished(1);
    const [found] = await admin('SELECT workflow_id FROM relay.workflow_runs WHERE id = $1', [
      template,
    ]);
    const start = async () => {
      const answer = await tenant.owner.call(
        'POST',
        `/tenants/${tenant.id}/workflows/${String(found?.['workflow_id'])}/runs`,
        { input: {} },
        { 'idempotency-key': key },
      );
      assert.equal(answer.status, 202, JSON.stringify(answer.body));
      return field(answer.body, 'id');
    };
    const old = await start();
    await work();
    await age([old], 31);
    return { old, again: start };
  }

  it('does not deadlock with a start that uses an old key again', async () => {
    const { old, again } = await startWithKey();
    const [started, purged] = await engine.inOrder(
      tenant,
      ['start_run', again],
      ['purge_runs', () => store().purgeRuns(tenant.id, [old], limits)],
    );
    assert.notEqual(started, old);
    assert.equal(purged.runs, 1);
    assert.equal(await again(), started, 'the key now belongs to the new run');
    assert.equal(await work(), 2);
  });

  it('lets a start wait that comes second, and start a new run', async () => {
    const { old, again } = await startWithKey();
    const [purged, started] = await engine.inOrder(
      tenant,
      ['purge_runs', () => store().purgeRuns(tenant.id, [old], limits)],
      ['start_run', again],
    );
    assert.equal(purged.runs, 1);
    assert.notEqual(started, old);
    assert.equal(await work(), 2);
  });

  it('does not wait for a key in use, and leaves only its run for later', async () => {
    const { old } = await startWithKey();
    const others = await finished(2);
    await age(others, 31);
    const listed = [old, ...others];
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.idempotency_keys WHERE run_id = $1 FOR UPDATE', [
        old,
      ]);
      assert.equal((await store().purgeRuns(tenant.id, listed, limits)).runs, 2);
    });
    assert.equal((await rowsOf([old]))['task_runs'], 2);
    assert.equal((await store().purgeRuns(tenant.id, listed, limits)).runs, 1);
  });

  it('happens once if two schedulers do it, and disturbs no claim', async () => {
    const old = await finished(30);
    await age(old, 31);
    const fresh = await engine.runs(tenant, pair, 20);
    const metrics = [new Metrics(), new Metrics()];
    const [done] = await Promise.all([
      work(),
      ...metrics.map((own) => newScheduler(quiet, own).purge()),
    ]);
    assert.deepEqual(await rowsOf(old), nothing);
    assert.equal(done, 2 * fresh.length);
    const counted = await Promise.all(metrics.map((own) => own.render()));
    const total = counted
      .map((text) => Number(/purged_total\{kind="runs"\} (\d+)/.exec(text)?.[1] ?? 0))
      .reduce((sum, value) => sum + value, 0);
    assert.equal(total, old.length);
  });

  it('leaves a busy workspace for later, and goes on with the others', async () => {
    const busy = await finished(1);
    const other = await engine.tenant();
    const free = await finished(1, other);
    await age(busy, 40);
    await age(free, 31);
    let logs = '';
    const logger = createLogger({
      service: 'test',
      level: 'info',
      destination: { write: (line: string) => void (logs += line) },
    });
    await withTenant(engine.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      await newScheduler(logger).purge(); // Gives up after its lock timeout.
    });
    assert.deepEqual(await rowsOf(free), nothing);
    assert.equal((await rowsOf(busy))['workflow_runs'], 1);
    assert.match(logs, /cannot remove old runs/);
    await newScheduler().purge();
    assert.deepEqual(await rowsOf(busy), nothing);
  });

  it('takes small steps, but never splits a run', () => {
    const run = (runId: string, tasks: number) => ({ tenantId: 't', runId, tasks });
    const runs = [run('a', 40), run('b', 60), run('c', 1), run('d', 100), run('e', 5)];
    assert.deepEqual(inBatches(runs, 100), [['a', 'b'], ['c'], ['d'], ['e']]);
    assert.deepEqual(inBatches([], 100), []);
  });

  it('does not get slower with the history, because every reference has an index', async () => {
    // PostgreSQL looks for references to each row that is deleted. The first two columns of some
    // index must be the tenant and something that belongs to the reference.
    const slow = await admin(`
      SELECT c.conrelid::regclass::text AS source, c.conname FROM pg_constraint c
      WHERE c.contype = 'f' AND c.connamespace = 'relay'::regnamespace
        AND c.confrelid IN ('relay.workflow_runs'::regclass, 'relay.task_runs'::regclass)
        AND NOT EXISTS (
          SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indpred IS NULL
            AND i.indkey[0] = ANY (c.conkey) AND i.indkey[1] = ANY (c.conkey))`);
    assert.deepEqual(slow, []);
  });
});

describe('other old data', () => {
  it('loses expired keys and sessions, and keeps those that still count', async () => {
    const [run = assert.fail()] = await finished(1);
    const guest = await engine.api.person(`p-${randomUUID().slice(0, 8)}`);
    await admin(
      `UPDATE relay.idempotency_keys SET expires_at = now() - interval '1 second'
      WHERE run_id = $1`,
      [run],
    );
    await admin(
      `UPDATE relay.user_sessions SET created_at = now() - interval '9 hours',
      expires_at = now() - interval '1 second' WHERE user_id = $1`,
      [guest.id],
    );
    const [kept = assert.fail()] = await engine.runs(tenant, [{ id: 'a' }]);
    await work();
    const purged = await store().purgeExpired(limits, 1_000);
    assert.partialDeepStrictEqual(purged, { idempotencyKeys: 1, sessions: 1, auditEvents: 0 });
    assert.equal((await rowsOf([run]))['workflow_runs'], 1, 'the run is young');
    assert.equal((await rowsOf([kept]))['idempotency_keys'], 1);
    assert.equal((await guest.call('GET', '/me')).status, 401);
    assert.equal((await tenant.owner.call('GET', '/me')).status, 200);
  });

  it('loses the old history of schedules, but no firing that still waits', async () => {
    const [run = assert.fail()] = await finished(1);
    const [version] = await admin('SELECT version_id FROM relay.workflow_runs WHERE id = $1', [
      run,
    ]);
    const [schedule] = await admin(
      `INSERT INTO relay.workflow_schedules (tenant_id, name, version_id, cron, time_zone, input,
         misfire_policy, overlap_policy, backlog_retry_at)
       VALUES ($1, 'nightly', $2, '0 0 1 1 *', 'UTC', '{}', 'SKIP', 'ALLOW', 'infinity')
       RETURNING id`,
      [tenant.id, version?.['version_id']],
    );
    await admin(
      `INSERT INTO relay.schedule_firings (tenant_id, schedule_id, scheduled_at, status, reason)
       SELECT $1, $2, now() - f.days * interval '1 day', f.status, f.reason
       FROM (VALUES (31, 'SKIPPED', 'MISSED'), (29, 'SKIPPED', 'MISSED'), (32, 'PENDING', NULL))
         AS f (days, status, reason)`,
      [tenant.id, schedule?.['id']],
    );
    assert.equal((await store().purgeExpired(limits, 1_000)).firings, 1);
    const left = await admin(
      `SELECT status, round(extract(epoch FROM now() - scheduled_at) / 86400)::integer AS days
       FROM relay.schedule_firings WHERE schedule_id = $1 ORDER BY days`,
      [schedule?.['id']],
    );
    assert.deepEqual(left, [
      { status: 'SKIPPED', days: 29 },
      { status: 'PENDING', days: 32 },
    ]);
  });

  it('loses old audit events, and says so in the audit log', async () => {
    const events = async () =>
      (
        await admin(
          `SELECT action, details FROM relay.audit_events WHERE tenant_id = $1 ORDER BY at, action`,
          [tenant.id],
        )
      ).map((row) => ({ action: row['action'], details: row['details'] }));
    const other = await engine.tenant();
    await admin(
      `INSERT INTO relay.audit_events (tenant_id, at, actor_kind, action, resource_type, outcome)
       SELECT t.id, now() - d.days * interval '1 day', 'system', 'test.' || d.days, 'test', 'ALLOWED'
       FROM (VALUES ($1::uuid), ($2::uuid)) AS t (id), (VALUES (364), (366), (400)) AS d (days)`,
      [tenant.id, other.id],
    );
    assert.equal((await store().purgeExpired(limits, 1_000)).auditEvents, 4);
    const left = await events();
    assert.deepEqual(
      left.map(({ action }) => action),
      ['test.364', 'tenant.create', 'audit.purge'],
    );
    assert.partialDeepStrictEqual(left.at(-1)?.details, { olderThanDays: 365, events: 2 });
    assert.equal((await store().purgeExpired(limits, 1_000)).auditEvents, 0);
  });

  it('is removed in steps of a limited size', async () => {
    await admin(
      `INSERT INTO relay.audit_events (tenant_id, at, actor_kind, action, resource_type, outcome)
       SELECT $1, now() - interval '400 days', 'system', 'test.old', 'test', 'ALLOWED'
       FROM generate_series(1, 1500)`,
      [tenant.id],
    );
    assert.equal((await store().purgeExpired(limits, 100)).auditEvents, 100);
    assert.equal((await store().purgeExpired(limits, 1_000_000)).auditEvents, 1_000);
    await newScheduler().purge();
    const [left] = await admin(
      `SELECT count(*)::integer AS count FROM relay.audit_events WHERE action = 'test.old'`,
    );
    assert.equal(left?.['count'], 0);
  });

  it('is removed by a running scheduler, which stops at once when asked', async () => {
    const old = await finished(3);
    await age(old, 31);
    const scheduler = newScheduler();
    scheduler.start();
    let stopping = 0;
    try {
      await waitFor('the old runs to go', async () =>
        (await rowsOf(old))['workflow_runs'] === 0 ? true : undefined,
      );
    } finally {
      stopping = performance.now();
      await scheduler.stop();
    }
    assert.ok(performance.now() - stopping < 5_000);
  });
});
