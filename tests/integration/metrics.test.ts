import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createRecoveryQueue, createScheduleQueue } from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { Metrics } from '@relay/telemetry';
import { createRegistry } from '@relay/task-sdk';
import { demoHandlers } from '@relay/worker/handlers';
import { Worker } from '@relay/worker/worker';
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
  // The numbers are about the whole system, so nothing of earlier tests may be left.
  await engine.api.database.admin('TRUNCATE relay.workflow_runs CASCADE');
  await engine.api.database.admin(
    'UPDATE relay.tenant_runtime SET active_tasks = 0, ready_tasks = 0, open_runs = 0, run_bytes = 0',
  );
  tenant = await engine.tenant();
});
afterEach(async () => {
  await engine.assertConsistent();
});

const admin = (text: string, values: unknown[] = []) => engine.api.database.admin(text, values);
const queue = () => createRecoveryQueue(engine.schedulerPool);
const status = () => queue().status();
const start = async (
  nodes: readonly TestNode[],
  of = tenant,
  settings: { maxActiveTasks?: number; runTimeoutMs?: number } = {},
): Promise<string> => (await engine.runs(of, nodes, 1, {}, settings))[0] ?? assert.fail();
/** Makes a task look as if it had become ready this long ago. */
const age = (run: string, node: string, seconds: number) =>
  admin(
    `UPDATE relay.task_runs SET available_at = clock_timestamp() - make_interval(secs => $3)
     WHERE run_id = $1 AND node_id = $2`,
    [run, node, seconds],
  );
const near = (ms: number, seconds: number, what = '') => {
  assert.ok(ms >= seconds * 1_000 && ms < (seconds + 10) * 1_000, `${what}: ${ms} ms`);
};

describe('the oldest waiting task', () => {
  it('is 0 if nothing waits', async () => {
    assert.deepEqual(await status(), {
      ready: 0,
      active: 0,
      oldestMs: 0,
      lateMs: { runs: 0, leases: 0, retries: 0, schedules: 0 },
    });
  });

  it('is found among all types, versions and tenants, also if no worker knows it', async () => {
    const other = await engine.tenant();
    const nodes = ['demo.classify', 'demo.extract', 'demo.fetch', 'demo.notify'].map((type) => ({
      id: type.slice(5),
      type,
    }));
    const runs = [await start(nodes), await start(nodes, other)];
    for (const run of runs) for (const { id } of nodes) await age(run, id, 20);
    assert.equal((await status()).ready, 8);
    for (const run of runs) {
      for (const { id } of nodes) {
        await age(run, id, 100);
        near((await status()).oldestMs, 100, id);
        await age(run, id, 20);
      }
    }
    near((await status()).oldestMs, 20);
    const two = await start([{ id: 'old' }, { id: 'new' }]);
    await admin("UPDATE relay.task_runs SET handler_version = 7 WHERE node_id = 'new'");
    await age(two, 'new', 200);
    near((await status()).oldestMs, 200, 'a second version of the same type');
  });

  it('does not count what waits for a limit of its own', async () => {
    const run = await start([{ id: 'a' }, { id: 'b' }, { id: 'c', type: 'demo.fetch' }]);
    for (const node of ['a', 'b', 'c']) await age(run, node, 100);
    const limit = (max: number) =>
      admin(
        `INSERT INTO relay.task_type_limits VALUES ($1, 'demo.extract', $2)
         ON CONFLICT (tenant_id, handler_type) DO UPDATE SET max_active = EXCLUDED.max_active`,
        [tenant.id, max],
      );
    await limit(1);
    await age(run, 'c', 40);
    near((await status()).oldestMs, 100, 'the type still has room');
    const [first] = await engine.claim(worker, 1, 30_000, [{ type: 'demo.extract', version: 1 }]);
    assert.ok(first);
    near((await status()).oldestMs, 40, 'only the other type has room');
    await admin('UPDATE relay.tenant_limits SET max_active_tasks = 1 WHERE tenant_id = $1', [
      tenant.id,
    ]);
    const full = await status();
    assert.deepEqual([full.ready, full.active, full.oldestMs], [2, 1, 0]);
  });

  it('does not count a paused run, or what its run holds back', async () => {
    const paused = await start([{ id: 'a' }]);
    await age(paused, 'a', 100);
    await engine.control(tenant, paused, 'pause');
    assert.equal((await status()).oldestMs, 0);
    const limited = await start([{ id: 'a' }, { id: 'b' }], tenant, { maxActiveTasks: 1 });
    await age(limited, 'a', 20);
    await age(limited, 'b', 100);
    near((await status()).oldestMs, 20);
  });
});

it('a long queue costs no more to measure than a short one', async () => {
  const blocks = async () => {
    await admin('ANALYZE relay.task_runs, relay.workflow_runs');
    await status(); // Reads the catalogue, which is not part of the cost.
    const plan = await engine.schedulerPool.query<{ 'QUERY PLAN': [{ Plan: Plan }] }>(
      'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM relay.queue_status()',
    );
    const top = plan.rows[0]?.['QUERY PLAN'][0].Plan;
    return (top?.['Shared Hit Blocks'] ?? NaN) + (top?.['Shared Read Blocks'] ?? NaN);
  };
  interface Plan {
    'Shared Hit Blocks': number;
    'Shared Read Blocks': number;
  }
  const wide = Array.from({ length: 100 }, (_, index) => ({ id: `n${index}` }));
  await start(wide);
  const short = await blocks();
  await engine.runs(tenant, wide, 29);
  const long = await blocks();
  assert.equal((await status()).ready, 3_000);
  // About 15 blocks each. Reading every waiting task takes about 100.
  assert.ok(short <= 40 && long <= 40, `${short} blocks for 100 tasks, ${long} for 3,000`);
});

describe('overdue work', () => {
  it('is told apart, and is 0 until it is due', async () => {
    const run = await start([{ id: 'a', maxAttempts: 2 }, { id: 'b' }]);
    const tasks = await engine.claim(worker);
    const [a, b] = ['a', 'b'].map((id) => tasks.find(({ nodeId }) => nodeId === id));
    assert.ok(a && b);
    const error = { code: 'TRANSIENT', message: 'again' } as const;
    await engine.queue.complete(worker, a, { next: 'RETRY_WAIT', delayMs: 60_000, error });
    assert.deepEqual((await status()).lateMs, { runs: 0, leases: 0, retries: 0, schedules: 0 });

    await age(run, 'a', 40);
    await admin(
      `UPDATE relay.task_runs SET lease_expires_at = clock_timestamp() - interval '50 seconds'
       WHERE run_id = $1 AND node_id = 'b'`,
      [run],
    );
    await admin(
      `UPDATE relay.workflow_runs SET deadline_at = clock_timestamp() - interval '70 seconds'
       WHERE id = $1`,
      [run],
    );
    const { lateMs } = await status();
    near(lateMs.retries, 40, 'retries');
    near(lateMs.leases, 50, 'leases');
    near(lateMs.runs, 70, 'runs');
    assert.equal(lateMs.schedules, 0);
    // The run waits only for the handler from now on, and no scheduler can do more.
    await engine.cancel(tenant, run);
    assert.equal((await status()).lateMs.runs, 0);
  });

  it('includes schedules', async () => {
    const run = await start([{ id: 'a' }]);
    const found = await admin('SELECT workflow_id FROM relay.workflow_runs WHERE id = $1', [run]);
    const created = await tenant.owner.call('POST', `/tenants/${tenant.id}/schedules`, {
      name: 'S',
      workflowId: found.rows[0]?.['workflow_id'],
      cron: '0 0 1 1 *',
      timeZone: 'UTC',
      input: {},
    });
    assert.equal(created.status, 201);
    assert.equal((await status()).lateMs.schedules, 0);
    await admin(
      "UPDATE relay.workflow_schedules SET next_fire_at = clock_timestamp() - interval '40 seconds'",
    );
    near((await status()).lateMs.schedules, 40);
    await admin('DELETE FROM relay.workflow_schedules');
  });
});

it('a claim tells how long each task waited, and a retry counts from when it was due', async () => {
  const run = await start([{ id: 'a', maxAttempts: 2 }, { id: 'b' }]);
  await age(run, 'a', 30);
  const tasks = await engine.claim(worker);
  const waited = (id: string) => tasks.find(({ nodeId }) => nodeId === id)?.waitedMs ?? NaN;
  near(waited('a'), 30);
  near(waited('b'), 0);
  const [first] = tasks.filter(({ nodeId }) => nodeId === 'a');
  assert.ok(first);
  const error = { code: 'TRANSIENT', message: 'again' } as const;
  await engine.queue.complete(worker, first, { next: 'RETRY_WAIT', delayMs: 0, error });
  await queue().promoteRetries(tenant.id, 10);
  const [again] = await engine.claim(worker);
  near(again?.waitedMs ?? NaN, 0);
});

it('a worker records the waiting time of what it claims', async (t) => {
  const run = await start([{ id: 'a' }]);
  await age(run, 'a', 40);
  const metrics = new Metrics();
  const started = new Worker({
    workerId: worker,
    queue: engine.queue,
    registry: createRegistry(demoHandlers),
    logger: quiet,
    metrics,
    concurrency: 1,
    leaseMs: 30_000,
    heartbeatMs: 10_000,
    pollMs: { min: 10, max: 50 },
    drainMs: 5_000,
  });
  assert.match(await metrics.render(), /^relay_worker_attempts_total\{result="LOST"\} 0$/m);
  started.start();
  t.after(() => started.stop());
  await waitFor('the run', async () => (await engine.runStatus(run)) === 'SUCCEEDED' || undefined);
  const text = await metrics.render();
  assert.match(text, /^relay_worker_dispatch_seconds_bucket\{le="30"\} 0$/m);
  assert.match(text, /^relay_worker_dispatch_seconds_bucket\{le="60"\} 1$/m);
});

it('only the scheduler may read the status', async () => {
  for (const pool of [engine.pool, engine.api.pool]) {
    await assert.rejects(pool.query('SELECT * FROM relay.queue_status()'), /permission denied/);
  }
});

it('the scheduler shows the numbers, and nothing rather than old ones after a failure', async () => {
  const run = await start([{ id: 'a' }]);
  await age(run, 'a', 100);
  const metrics = new Metrics();
  const real = queue();
  let answer = () => real.status();
  let backups = () => real.backups();
  const scheduler = new Scheduler({
    queue: {
      ...real,
      status: () => answer(),
      backups: () => backups(),
    },
    schedules: createScheduleQueue(engine.schedulerPool),
    logger: quiet,
    metrics,
    sweepMs: 1_000,
    reconcileMs: 1_000,
    ...engine.retention(),
  });
  const read = async (name: string): Promise<string | undefined> =>
    (await metrics.render())
      .split('\n')
      .find((line) => line.startsWith(`${name} `))
      ?.slice(name.length + 1);
  assert.match((await read('relay_queue_oldest_seconds')) ?? '', /nan/i);
  await scheduler.measure();
  assert.equal(await read('relay_queue_ready_tasks'), '1');
  near(Number(await read('relay_queue_oldest_seconds')) * 1_000, 100);
  assert.equal(await read('relay_scheduler_late_seconds{work="leases"}'), '0');
  const lateMs = { runs: 1_000, leases: 2_000, retries: 3_000, schedules: 4_000 };
  answer = () => Promise.resolve({ ready: 5, active: 6, oldestMs: 7_000, lateMs });
  await scheduler.measure();
  assert.equal(await read('relay_queue_active_tasks'), '6');
  for (const [work, ms] of Object.entries(lateMs)) {
    assert.equal(await read(`relay_scheduler_late_seconds{work="${work}"}`), String(ms / 1_000));
  }
  // Development has no backups, and nothing to warn about.
  assert.equal(await read('relay_backup_age_seconds{of="backup"}'), undefined);
  assert.match((await read('relay_backup_damaged')) ?? '', /nan/i);
  const ageMs = { backup: Infinity, check: 2_000, archive: 3_000 };
  backups = () => Promise.resolve({ ageMs, damaged: true });
  await scheduler.measure();
  assert.equal(await read('relay_backup_age_seconds{of="backup"}'), '+Inf');
  assert.equal(await read('relay_backup_age_seconds{of="check"}'), '2');
  assert.equal(await read('relay_backup_age_seconds{of="archive"}'), '3');
  assert.equal(await read('relay_backup_damaged'), '1');
  answer = () => Promise.reject(new Error('away'));
  await assert.rejects(scheduler.measure(), /away/);
  assert.match((await read('relay_queue_oldest_seconds')) ?? '', /nan/i);
  assert.match((await read('relay_scheduler_late_seconds{work="leases"}')) ?? '', /nan/i);
  assert.equal(await read('relay_backup_age_seconds{of="backup"}'), undefined);
  assert.match((await read('relay_backup_damaged')) ?? '', /nan/i);
  // Known from the start, so that the first problem already counts as an increase.
  assert.equal(await read('relay_scheduler_inconsistencies_total{problem="RUN_COUNTERS"}'), '0');
  assert.equal(await read('relay_scheduler_firings_total{result="BACKLOG_FULL"}'), '0');
});

describe('the monitoring stack', () => {
  it('has alerts that begin, end and stay quiet as they should', async () => {
    const compose = await readFile('infra/compose.yaml', 'utf8');
    const image = /prom\/prometheus:\S+/.exec(compose)?.[0] ?? assert.fail();
    const promtool = (...command: string[]) =>
      promisify(execFile)('docker', [
        ...['run', '--rm', '--network', 'none', '--entrypoint', 'promtool'],
        ...['-v', `${process.cwd()}/infra/monitoring:/etc/prometheus:ro`, image, ...command],
      ]);
    const checked = await promtool('check', 'config', '/etc/prometheus/prometheus.yaml');
    assert.match(checked.stdout, /SUCCESS/);
    const tested = await promtool('test', 'rules', '/etc/prometheus/alerts.test.yaml');
    assert.match(tested.stdout, /SUCCESS/);
  });

  it('stays within the memory that is planned for it', async () => {
    const compose = await readFile('infra/compose.yaml', 'utf8');
    const limits = compose
      .split(/\n {2}(?=\w+:\n)/)
      .filter((service) => service.includes('<<: *monitor'))
      .map((service) => Number(/mem_limit: (\d+)m/.exec(service)?.[1]));
    assert.equal(limits.length, 4);
    assert.ok(limits.reduce((sum, limit) => sum + limit) <= 768, limits.join(' + '));
  });

  it('has a test for every alert in which it fires', async () => {
    const names = (text: string, pattern: RegExp) =>
      [...new Set([...text.matchAll(pattern)].map(([, name]) => name))].sort();
    const rules = await readFile('infra/monitoring/alerts.yaml', 'utf8');
    const tests = await readFile('infra/monitoring/alerts.test.yaml', 'utf8');
    const defined = names(rules, /- alert: (\w+)/g);
    assert.ok(defined.length > 10);
    assert.deepEqual(names(tests, /labels:\s*'ALERTS\{alertname="(\w+)"/g), defined);
    // Somebody who is woken up must find what to do.
    const sections = (await readFile('docs/runbooks/alerts.md', 'utf8')).split(/^## /m);
    for (const rule of rules.split(/- alert: /).slice(1)) {
      const name = /^\w+/.exec(rule)?.[0] ?? '';
      assert.ok(rule.includes(`runbook: docs/runbooks/alerts.md#${name.toLowerCase()}\n`), name);
      const section = sections.find((text) => text.startsWith(`${name}\n`)) ?? '';
      assert.match(section, /\*\*Look[^]+\*\*Repair/, name);
    }
  });
});
