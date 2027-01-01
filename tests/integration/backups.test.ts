import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { createRecoveryQueue } from '@relay/persistence';
import { TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';

// What the database knows about its backups, and what happens to it after a restore. The backups
// themselves are tested by `npm run test:restore`.

const worker = randomUUID();
let engine: TestEngine;
let tenant: TestTenant;
let signInAgain: () => Promise<TestTenant['owner']>;

before(async () => {
  engine = await TestEngine.start();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
  const name = `p-${randomUUID().slice(0, 8)}`;
  const owner = await engine.api.person(name);
  tenant = { id: await engine.api.tenantOf(owner), owner };
  signInAgain = () => engine.api.person(name);
});
afterEach(async () => {
  await engine.assertConsistent();
});

const admin = async (text: string, values: unknown[] = []) =>
  (await engine.api.database.admin(text, values)).rows;
const backups = () => createRecoveryQueue(engine.schedulerPool).backups();
const ago = (seconds: number) => `clock_timestamp() - interval '${seconds} seconds'`;
const near = (ms: number | undefined, seconds: number) => {
  assert.ok(ms !== undefined && ms >= seconds * 1_000 && ms < (seconds + 10) * 1_000, String(ms));
};

describe('the state of the backups', () => {
  it('is unknown where there are none', async () => {
    assert.equal(await backups(), undefined);
  });

  it('is infinitely old until the first backup, and then has an age', async (t) => {
    t.after(() => admin('DELETE FROM relay.backup_state'));
    await admin('INSERT INTO relay.backup_state DEFAULT VALUES');
    const first = await backups();
    assert.equal(first?.ageMs.backup, Infinity);
    assert.equal(first.ageMs.check, Infinity);
    assert.ok(first.ageMs.archive >= 0);
    assert.equal(first.damaged, false);
    await admin(
      `UPDATE relay.backup_state SET last_backup_at = ${ago(100)}, checked_at = ${ago(50)},
         damaged = true`,
    );
    const second = await backups();
    near(second?.ageMs.backup, 100);
    near(second?.ageMs.check, 50);
    assert.equal(second?.damaged, true);
    await assert.rejects(admin('INSERT INTO relay.backup_state DEFAULT VALUES'), /duplicate key/);
  });

  it('can be read only by the scheduler, and changed by no program', async () => {
    for (const pool of [engine.pool, engine.api.pool]) {
      await assert.rejects(pool.query('SELECT * FROM relay.backup_status()'), /permission denied/);
    }
    for (const pool of [engine.pool, engine.api.pool, engine.schedulerPool]) {
      for (const statement of [
        'INSERT INTO relay.backup_state DEFAULT VALUES',
        'SELECT * FROM relay.after_restore()',
      ]) {
        await assert.rejects(pool.query(statement), /permission denied/);
      }
    }
  });
});

describe('after a restore', () => {
  // As the administrator of a managed database would. Row-level security applies to everybody but a
  // superuser, and must not hide the runs from this call.
  const restored = async () => {
    const { exitCode, output } = await engine.api.database.container.exec([
      ...['psql', '-U', 'provider_admin', '-d', 'relay', '-Atc'],
      'SELECT run_id FROM relay.after_restore()',
    ]);
    assert.equal(exitCode, 0, output);
    return output.trim().split('\n').filter(Boolean);
  };
  before(async () => {
    await admin('CREATE ROLE provider_admin LOGIN IN ROLE relay_migrator');
    await admin('CREATE ROLE stranger LOGIN');
  });
  it('only an administrator of Relay may say so, and others are told', async () => {
    const { exitCode, output } = await engine.api.database.container.exec([
      ...['psql', '-U', 'stranger', '-d', 'relay', '-Atc', 'SELECT relay.after_restore()'],
    ]);
    assert.notEqual(exitCode, 0);
    assert.match(output, /permission denied/);
  });
  const start = async (nodes: readonly TestNode[]): Promise<string> =>
    (await engine.runs(tenant, nodes))[0] ?? assert.fail();
  const charge = { id: 'charge', type: 'demo.charge' };

  it('a run waits for a person if it has a task that may already have run', async () => {
    const ready = await start([charge]);
    const later = await start([{ id: 'first' }, { ...charge, dependsOn: ['first'] }]);
    const safe = await start([{ id: 'first' }]);
    assert.deepEqual((await restored()).sort(), [ready, later].sort());
    assert.equal(await engine.runStatus(safe), 'QUEUED');
    // Nothing of the paused runs starts, and the others go on.
    const claimed = await engine.claim(worker);
    assert.deepEqual(
      claimed.map(({ runId }) => runId),
      [safe],
    );
    for (const run of [ready, later]) {
      assert.equal(await engine.runStatus(run), 'PAUSED');
      const audit = await admin(
        `SELECT actor_kind, details FROM relay.audit_events
         WHERE tenant_id = $1 AND action = 'run.pause' AND resource_id = $2`,
        [tenant.id, run],
      );
      assert.deepEqual(audit, [{ actor_kind: 'system', details: { reason: 'RESTORED' } }]);
    }
    assert.deepEqual(await restored(), [], 'a second time changes nothing');
    // A person decides that it did not run.
    const back = { ...tenant, owner: await signInAgain() };
    assert.equal((await engine.control(back, ready, 'resume')).status, 200);
    const [task] = await engine.claim(worker);
    assert.equal(task?.runId, ready);
  });

  it('an attempt that was running is not started again either', async () => {
    const run = await start([charge]);
    const [task] = await engine.claim(worker, 1);
    assert.ok(task);
    assert.deepEqual(await restored(), [], 'its lease decides, as after any lost worker');
    await admin(`UPDATE relay.task_runs SET lease_expires_at = ${ago(1)} WHERE run_id = $1`, [run]);
    const queue = createRecoveryQueue(engine.schedulerPool);
    const expired = (await queue.expiredLeases(100)).find(({ runId }) => runId === run);
    assert.ok(expired);
    const error = { code: 'LEASE_EXPIRED', message: 'again' } as const;
    await queue.settleExpired(expired, { next: 'RETRY_WAIT', delayMs: 0, error });
    const [found] = await admin(
      `SELECT k.state, a.error ->> 'code' AS code
       FROM relay.task_runs k JOIN relay.task_attempts a ON a.task_id = k.id WHERE k.run_id = $1`,
      [run],
    );
    assert.deepEqual(found, { state: 'FAILED', code: 'REVIEW_REQUIRED' });
  });

  it('everybody has to sign in again', async () => {
    assert.equal((await tenant.owner.call('GET', '/me')).status, 200);
    await restored();
    assert.equal((await tenant.owner.call('GET', '/me')).status, 401);
  });
});
