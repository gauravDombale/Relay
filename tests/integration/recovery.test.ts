import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { withTenant } from '@relay/persistence';
import { TestEngine, waitFor, type TestNode } from '../support/engine.ts';
import {
  environment,
  freePort,
  startProcess,
  type RunningProcess,
  type Service,
} from '../support/processes.ts';

// Real programs, really killed. The other tests cover each step alone; these cover the whole.

let engine: TestEngine;
let running: RunningProcess[] = [];

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
afterEach(async () => {
  for (const { child } of running) child.kill('SIGKILL');
  await Promise.all(running.map(({ exited }) => exited));
  running = [];
});

async function launch(service: Service): Promise<RunningProcess> {
  const started = startProcess(service, {
    ...environment(engine.api.database, service, await freePort()),
    // Shorter than in production, but long enough for a busy test computer. With 1 second, a slow
    // database made healthy workers lose tasks, until no attempts were left.
    WORKER_LEASE_MS: '3000',
    WORKER_HEARTBEAT_MS: '1000',
    SCHEDULER_SWEEP_MS: '200',
    SCHEDULER_RECONCILE_MS: '500',
  });
  running.push(started);
  await waitFor(`the ${service} to start`, () =>
    Promise.resolve(started.output().includes('service started') || undefined),
  );
  return started;
}

const slow = { durationMs: 1_500 };
const diamond: TestNode[] = [
  { id: 'fetch', type: 'demo.fetch' },
  { id: 'extract', dependsOn: ['fetch'], config: slow },
  { id: 'classify', type: 'demo.classify', dependsOn: ['fetch'], config: slow },
  { id: 'notify', type: 'demo.notify', dependsOn: ['extract', 'classify'] },
];
/** Waits for the run. If it fails, the error shows where it is stuck. */
async function succeeded(run: string): Promise<void> {
  try {
    await waitFor(
      `run ${run}`,
      async () => {
        // The database may be restarting, which is not an answer.
        const status = await engine.runStatus(run).catch(() => undefined);
        assert.notEqual(status, 'FAILED');
        return status === 'SUCCEEDED' || undefined;
      },
      40_000,
    );
  } catch (error) {
    const tasks = await engine.api.database.admin(
      `SELECT node_id, state, claimable, attempt_count, fence, error ->> 'code' AS code,
         available_at, lease_owner, lease_expires_at, clock_timestamp() AS now
       FROM relay.task_runs WHERE run_id = $1 ORDER BY node_index`,
      [run],
    );
    const attempts = await engine.api.database.admin(
      `SELECT k.node_id, a.attempt_no, a.outcome, a.worker_id, a.started_at, a.finished_at
       FROM relay.task_attempts a JOIN relay.task_runs k ON k.id = a.task_id
       WHERE a.run_id = $1 ORDER BY a.started_at`,
      [run],
    );
    const details = [
      ...tasks.rows.map((row) => JSON.stringify(row)),
      ...attempts.rows.map((row) => JSON.stringify(row)),
      ...running.map(({ child, output }) => `process ${child.pid}: ${output().slice(-3_000)}`),
    ];
    throw new Error(`The run did not succeed.\n${details.join('\n')}`, { cause: error });
  }
}
/**
 * Runs one task with an effect, and kills its worker after the effect has happened but before
 * Relay can record it. Then lets another worker and the scheduler deal with it.
 */
async function crashAfterEffect(type: string) {
  const workers = await Promise.all([launch('worker'), launch('worker')]);
  await launch('scheduler');
  const tenant = await engine.tenant();
  const [run] = await engine.runs(tenant, [
    { id: 'effect', type, handlerVersion: 2, config: { durationMs: 1_000 } },
    { id: 'after', dependsOn: ['effect'] },
  ]);
  assert.ok(run);
  const reference = `relay:${tenant.id}:${run}:effect`;
  const effects = async () =>
    (
      await engine.api.database.admin(
        'SELECT id, requests FROM demo_provider.effects WHERE reference = $1 ORDER BY at',
        [reference],
      )
    ).rows;
  const owner = await waitFor('the task to start', async () => {
    const task = await engine.api.database.admin(
      `SELECT lease_owner FROM relay.task_runs WHERE run_id = $1 AND state = 'RUNNING'`,
      [run],
    );
    return task.rows[0]?.['lease_owner'];
  });
  const victim = workers.find(({ output }) => output().includes(String(owner)));
  assert.ok(victim, 'the owner is one of our processes');

  // While the test holds this lock, no result can be committed. The provider does not need it.
  await withTenant(engine.api.pool, tenant.id, async (client) => {
    await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
    assert.deepEqual(await effects(), [], 'the lock came before the effect');
    await waitFor('the effect', async () => (await effects())[0], 4_000);
    victim.child.kill('SIGKILL');
    assert.deepEqual(await victim.exited, { code: null, signal: 'SIGKILL' });
    // PostgreSQL finishes a statement although its client is gone. One that waits for our lock
    // would still commit the result, so let it run into its lock timeout first.
    await waitFor('the last statement of the dead worker to end', async () => {
      const left = await engine.api.database.admin(
        `SELECT 1 FROM pg_stat_activity
         WHERE state = 'active' AND query LIKE '%relay.complete_task%' AND pid <> pg_backend_pid()`,
      );
      return left.rows.length === 0 || undefined;
    });
    const task = await engine.api.database.admin(
      "SELECT state FROM relay.task_runs WHERE run_id = $1 AND node_id = 'effect'",
      [run],
    );
    assert.deepEqual(task.rows, [{ state: 'RUNNING' }], 'Relay does not know about the effect');
  });

  const status = await waitFor('the run to end', async () => {
    const now = await engine.runStatus(run);
    return now === 'SUCCEEDED' || now === 'FAILED' ? now : undefined;
  });
  const attempts = await engine.api.database.admin(
    `SELECT a.attempt_no AS attempt, a.outcome, a.error ->> 'code' AS code, k.output
     FROM relay.task_attempts a JOIN relay.task_runs k ON k.id = a.task_id
     WHERE a.run_id = $1 AND k.node_id = 'effect' ORDER BY 1`,
    [run],
  );
  await engine.assertConsistent();
  assertNoReports();
  return { status, effects: await effects(), attempts: attempts.rows, run };
}
const assertNoReports = () => {
  for (const { output } of running) assert.ok(!output().includes('inconsistent state'), output());
};

describe('real processes', () => {
  it('finish a run although a worker is killed in the middle of it (F5)', async () => {
    const workers = await Promise.all([launch('worker'), launch('worker')]);
    await Promise.all([launch('scheduler'), launch('scheduler')]);
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, diamond);
    assert.ok(run);

    const owner = await waitFor('a slow task to start', async () => {
      const task = await engine.api.database.admin(
        `SELECT lease_owner FROM relay.task_runs
         WHERE run_id = $1 AND state = 'RUNNING' AND node_id <> 'fetch' LIMIT 1`,
        [run],
      );
      return task.rows[0]?.['lease_owner'];
    });
    const victim = workers.find(({ output }) => output().includes(String(owner)));
    assert.ok(victim, 'the owner is one of our processes');
    victim.child.kill('SIGKILL');
    assert.deepEqual(await victim.exited, { code: null, signal: 'SIGKILL' });
    await succeeded(run);

    const attempts = await engine.api.database.admin(
      `SELECT worker_id = $2 AS killed, outcome, count(*)::integer AS count
       FROM relay.task_attempts WHERE run_id = $1 GROUP BY 1, 2`,
      [run, owner],
    );
    const lost = attempts.rows.find(({ outcome }) => outcome === 'LEASE_EXPIRED');
    assert.equal(lost?.['killed'], true, 'only the killed worker lost attempts');
    const accepted = attempts.rows
      .filter(({ outcome }) => outcome === 'SUCCEEDED')
      .reduce((sum, { count }) => sum + Number(count), 0);
    assert.equal(accepted, 4, 'each task was accepted once');
    await engine.assertConsistent();
    assertNoReports();
  });

  it('keep a waiting retry although the only scheduler is killed (F11)', async () => {
    const [scheduler] = await Promise.all([launch('scheduler'), launch('worker')]);
    const tenant = await engine.tenant();
    // Delays are random, up to 5 s. With 10 tasks, some certainly wait long enough to be caught.
    const nodes = Array.from({ length: 10 }, (_, index) => ({
      id: `n${index}`,
      retryDelayMs: 5_000,
      config: { failFirstAttempts: 1 },
    }));
    const [run] = await engine.runs(tenant, nodes);
    assert.ok(run);
    const waiting = async (condition: string) =>
      (
        await engine.api.database.admin(
          `SELECT id, available_at FROM relay.task_runs
           WHERE run_id = $1 AND state = 'RETRY_WAIT' AND ${condition} ORDER BY id`,
          [run],
        )
      ).rows;
    await waitFor('a retry that is not due soon', async () => {
      const found = await waiting("available_at > clock_timestamp() + interval '1 second'");
      return found[0];
    });
    scheduler.child.kill('SIGKILL');
    assert.deepEqual(await scheduler.exited, { code: null, signal: 'SIGKILL' });

    await waitFor('every first attempt to end', async () => {
      const open = await engine.api.database.admin(
        `SELECT 1 FROM relay.task_runs WHERE run_id = $1 AND state IN ('READY', 'RUNNING')`,
        [run],
      );
      return open.rows.length === 0 || undefined;
    });
    const stored = await waiting('true');
    assert.ok(stored.length > 0);
    await waitFor('all of them to be overdue', async () =>
      (await waiting('available_at > clock_timestamp()')).length === 0 ? true : undefined,
    );
    assert.deepEqual(await waiting('true'), stored, 'nobody else releases them');

    await launch('scheduler');
    await succeeded(run);
    const attempts = await engine.api.database.admin(
      `SELECT a.attempt_no AS attempt, a.outcome, count(*)::integer AS count
       FROM relay.task_attempts a WHERE a.run_id = $1 GROUP BY 1, 2 ORDER BY 1`,
      [run],
    );
    assert.deepEqual(attempts.rows, [
      { attempt: 1, outcome: 'FAILED', count: 10 },
      { attempt: 2, outcome: 'SUCCEEDED', count: 10 },
    ]);
    const released = (await engine.events(run)).filter((event) => event.startsWith('TASK_READY'));
    assert.equal(new Set(released).size, 10);
    assert.equal(released.length, 10, 'each retry was released once');
    await engine.assertConsistent();
    assertNoReports();
  });

  it('repeat a lost notification with the same key, so that it happens once (F14)', async () => {
    const { status, effects, attempts } = await crashAfterEffect('demo.notify');
    assert.equal(status, 'SUCCEEDED');
    assert.equal(effects.length, 1);
    assert.equal(effects[0]?.['requests'], 2, 'the provider was asked twice');
    const output = { receipt: effects[0]['id'], deduplicated: true };
    assert.deepEqual(attempts, [
      { attempt: 1, outcome: 'LEASE_EXPIRED', code: 'LEASE_EXPIRED', output },
      { attempt: 2, outcome: 'SUCCEEDED', code: null, output },
    ]);
  });

  it('never repeat a lost charge, and ask for a review instead (F15)', async () => {
    const { status, effects, attempts, run } = await crashAfterEffect('demo.charge');
    assert.equal(status, 'FAILED');
    assert.deepEqual(await engine.states(run), { effect: 'FAILED', after: 'SKIPPED' });
    assert.equal(effects.length, 1, 'charged once');
    assert.deepEqual(attempts, [
      { attempt: 1, outcome: 'LEASE_EXPIRED', code: 'REVIEW_REQUIRED', output: null },
    ]);
  });

  it('finish every accepted run although PostgreSQL crashes (F9)', async () => {
    await Promise.all([launch('worker'), launch('worker'), launch('scheduler')]);
    const tenant = await engine.tenant();
    const runs = await engine.runs(tenant, diamond, 8);
    await waitFor('work in progress', async () => {
      const busy = await engine.api.database.admin(
        "SELECT 1 FROM relay.task_runs WHERE state = 'RUNNING' AND tenant_id = $1 LIMIT 1",
        [tenant.id],
      );
      return busy.rows[0];
    });

    // Killing one internal process makes PostgreSQL drop every connection and recover from its
    // write-ahead log, exactly as after a crash of the whole server.
    const started = 'SELECT pg_postmaster_start_time() AS at, pid FROM pg_stat_activity';
    const checkpointer = `${started} WHERE backend_type = 'checkpointer'`;
    const before = (await engine.api.database.admin(checkpointer)).rows[0];
    const killed = await engine.api.database.container.exec([
      'bash',
      '-c',
      `kill -9 ${Number(before?.['pid'])}`,
    ]);
    assert.equal(killed.exitCode, 0, killed.output);
    const recovered = await waitFor('PostgreSQL to recover', async () => {
      const row = await engine.api.database.admin(checkpointer).then(
        ({ rows }) => rows[0],
        () => undefined,
      );
      return row !== undefined && row['pid'] !== before?.['pid'] ? row : undefined;
    });
    assert.notEqual(recovered['pid'], before?.['pid']);

    for (const run of runs) await succeeded(run);
    await engine.assertConsistent();
    assertNoReports();
    for (const { child } of running) assert.equal(child.exitCode, null, 'no process gave up');
  });
});
