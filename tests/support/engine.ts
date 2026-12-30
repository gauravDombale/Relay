import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, WorkQueue } from '@relay/application';
import type { RunControl } from '@relay/domain';
import {
  createPool,
  createRetention,
  createWorkQueue,
  withTenant,
  type Pool,
} from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { demoHandlers } from '@relay/worker/handlers';
import { field, TestApi, type Answer, type Person, type TestApiOptions } from './api.ts';

export interface TestNode {
  readonly id: string;
  readonly dependsOn?: readonly string[];
  readonly type?: string;
  readonly handlerVersion?: number;
  readonly maxAttempts?: number;
  /** Also used as the longest delay, so that every attempt waits up to this long. */
  readonly retryDelayMs?: number;
  readonly timeoutMs?: number;
  readonly input?: object;
  readonly config?: object;
}

/** Asks until there is an answer. Fails after the time limit. */
export async function waitFor<T>(
  what: string,
  ask: () => Promise<T | undefined>,
  limitMs = 15_000,
): Promise<T> {
  const deadline = performance.now() + limitMs;
  for (;;) {
    const answer = await ask();
    if (answer !== undefined) return answer;
    assert.ok(performance.now() < deadline, `waited too long for ${what}`);
    await delay(10);
  }
}

export const quiet = createLogger({
  service: 'test',
  level: 'error',
  destination: { write: () => undefined },
});

/** The SQL function that a call uses, and the call. */
export type Queued<T> = readonly [name: string, call: () => Promise<T>];

/** One tenant with its owner. */
export interface TestTenant {
  readonly id: string;
  readonly owner: Person;
}

/** Each query lists rows that break a rule, so every one must return nothing. */
const consistencyChecks: Readonly<Record<string, string>> = {
  'run counters': `
    SELECT r.id FROM relay.workflow_runs r JOIN relay.task_runs k ON k.run_id = r.id
    GROUP BY r.id, r.tenant_id HAVING
      r.total <> count(*)
      OR r.active <> count(*) FILTER (WHERE k.state = 'RUNNING')
      OR r.ready <> count(*) FILTER (WHERE k.state = 'READY')
      OR r.succeeded <> count(*) FILTER (WHERE k.state = 'SUCCEEDED')
      OR r.failed <> count(*) FILTER (WHERE k.state = 'FAILED')
      OR r.unfinished <> count(*) FILTER (WHERE k.finished_at IS NULL)
      OR (r.unfinished = 0) <> (r.finished_at IS NOT NULL)`,
  'tenant counters': `
    SELECT t.tenant_id FROM relay.tenant_runtime t
    LEFT JOIN relay.workflow_runs r ON r.tenant_id = t.tenant_id
    GROUP BY t.tenant_id HAVING
      t.active_tasks <> coalesce(sum(r.active), 0)
      OR t.ready_tasks <> coalesce(sum(r.ready), 0)
      OR t.open_runs <> count(r.id) FILTER (WHERE r.finished_at IS NULL)`,
  'stored bytes': `
    SELECT t.tenant_id FROM relay.tenant_runtime t WHERE t.run_bytes <> (
      SELECT coalesce(sum(octet_length(r.input::text) + r.total * 4096), 0)
      FROM relay.workflow_runs r WHERE r.tenant_id = t.tenant_id
    ) + (
      SELECT coalesce(sum(octet_length(k.output::text)), 0)
      FROM relay.task_runs k WHERE k.tenant_id = t.tenant_id)`,
  'definition bytes': `
    SELECT t.tenant_id FROM relay.tenant_runtime t
    LEFT JOIN relay.tenant_storage s ON s.tenant_id = t.tenant_id
    WHERE coalesce(s.definition_bytes, 0) <> (
      SELECT coalesce(sum(octet_length(d.definition::text)), 0) FROM (
        SELECT tenant_id, definition FROM relay.workflow_drafts
        UNION ALL SELECT tenant_id, definition FROM relay.workflow_versions) AS d
      WHERE d.tenant_id = t.tenant_id)`,
  'nothing to claim in a paused run': `
    SELECT k.id FROM relay.task_runs k JOIN relay.workflow_runs r ON r.id = k.run_id
    WHERE r.status = 'PAUSED' AND k.state = 'READY' AND k.claimable`,
  'run limits': `
    SELECT r.id FROM relay.workflow_runs r JOIN relay.task_runs k ON k.run_id = r.id
    GROUP BY r.id, r.tenant_id
    HAVING r.active + count(*) FILTER (WHERE k.state = 'READY' AND k.claimable) > r.max_active`,
  'pending parents': `
    SELECT k.id FROM relay.task_runs k
    JOIN relay.task_edges e ON e.child_task_id = k.id
    JOIN relay.task_runs p ON p.id = e.parent_task_id
    WHERE k.state NOT IN ('SKIPPED', 'CANCELLED')
    GROUP BY k.id, k.tenant_id
    HAVING k.pending_parents <> count(*) FILTER (WHERE p.state <> 'SUCCEEDED')`,
  'events without gaps': `
    SELECT r.id FROM relay.workflow_runs r JOIN relay.run_events e ON e.run_id = r.id
    GROUP BY r.id, r.tenant_id
    HAVING r.next_event_seq <> count(*) + 1 OR max(e.seq) <> count(*)`,
  'one terminal event per finished task': `
    SELECT k.id FROM relay.task_runs k LEFT JOIN relay.run_events e
      ON e.run_id = k.run_id AND e.payload ->> 'taskId' = k.id::text
      AND e.type IN ('TASK_SUCCEEDED', 'TASK_FAILED', 'TASK_SKIPPED', 'TASK_CANCELLED',
        'TASK_IMPORTED')
    GROUP BY k.id, k.tenant_id
    HAVING count(e.seq) <> (k.finished_at IS NOT NULL)::integer`,
  'imported tasks': `
    SELECT k.id FROM relay.task_runs k JOIN relay.workflow_runs r ON r.id = k.run_id
    LEFT JOIN relay.task_runs old ON old.run_id = r.rerun_of AND old.node_id = k.node_id
    -- Retention may have removed the earlier run.
    WHERE k.imported AND EXISTS (SELECT 1 FROM relay.workflow_runs o WHERE o.id = r.rerun_of)
      AND (r.rerun_mode IS DISTINCT FROM 'FROM_FAILED'
      OR old.state IS DISTINCT FROM 'SUCCEEDED' OR old.output IS DISTINCT FROM k.output)`,
  schedules: `
    SELECT s.id FROM relay.workflow_schedules s LEFT JOIN relay.schedule_firings f
      ON f.tenant_id = s.tenant_id AND f.schedule_id = s.id AND f.status = 'PENDING'
    GROUP BY s.tenant_id, s.id HAVING count(f.schedule_id) > 10
      OR (s.backlog_retry_at IS NOT NULL) <> (count(f.schedule_id) > 0)`,
  'one run per started firing': `
    SELECT f.schedule_id FROM relay.schedule_firings f
    LEFT JOIN relay.workflow_runs r ON r.tenant_id = f.tenant_id AND r.id = f.run_id
    WHERE f.status = 'STARTED' GROUP BY f.schedule_id, f.run_id
    -- Retention may have removed the run of an old firing.
    HAVING count(*) <> 1
      OR (count(r.id) <> 1 AND min(f.scheduled_at) > now() - interval '1 day')`,
  attempts: `
    SELECT k.id FROM relay.task_runs k LEFT JOIN relay.task_attempts a ON a.task_id = k.id
    GROUP BY k.id, k.tenant_id HAVING k.attempt_count <> count(a.task_id)
      OR (k.state = 'RUNNING')::integer <>
        count(*) FILTER (WHERE a.task_id IS NOT NULL AND a.outcome IS NULL)
      OR count(*) FILTER (WHERE a.outcome = 'SUCCEEDED')
        <> (k.state = 'SUCCEEDED' AND NOT k.imported)::integer`,
};

/** Drives the engine through its real functions, connected as the real worker role. */
export class TestEngine {
  readonly api: TestApi;
  readonly pool: Pool;
  readonly queue: WorkQueue;
  readonly schedulerPool: Pool;

  private constructor(api: TestApi) {
    this.api = api;
    this.pool = createPool(api.database.config('worker', { poolMax: 12 }), 'relay-test', quiet);
    this.queue = createWorkQueue(this.pool);
    this.schedulerPool = createPool(
      api.database.config('scheduler', { poolMax: 8 }),
      'relay-test',
      quiet,
    );
  }

  static async start(options: TestApiOptions = {}): Promise<TestEngine> {
    return new TestEngine(await TestApi.start(undefined, options));
  }

  async stop(): Promise<void> {
    await this.pool.end();
    await this.schedulerPool.end();
    await this.api.stop();
  }

  /** What a scheduler needs for removing old data. It waits an hour before it looks again. */
  retention() {
    return {
      store: createRetention(this.schedulerPool),
      retentionMs: 3_600_000,
      retention: { runDays: 30, auditDays: 365 },
    };
  }

  async tenant(limits: Readonly<Record<string, number>> = {}): Promise<TestTenant> {
    const owner = await this.api.person(`p-${randomUUID().slice(0, 8)}`);
    const id = await this.api.tenantOf(owner);
    for (const [column, value] of Object.entries(limits)) {
      await this.api.database.admin(
        `UPDATE relay.tenant_limits SET ${column} = $2 WHERE tenant_id = $1`,
        [id, value],
      );
    }
    return { id, owner };
  }

  /** Publishes a workflow and starts it `count` times. Returns the run IDs. */
  async runs(
    tenant: TestTenant,
    nodes: readonly TestNode[],
    count = 1,
    input: object = {},
    settings: { readonly maxActiveTasks?: number; readonly runTimeoutMs?: number } = {},
  ): Promise<string[]> {
    const base = `/tenants/${tenant.id}/workflows`;
    const definition = {
      schemaVersion: 1,
      ...settings,
      nodes: nodes.map(({ maxAttempts = 3, retryDelayMs, type = 'demo.extract', ...node }) => ({
        handlerVersion: 1,
        ...node,
        type,
        retry: {
          maxAttempts,
          ...(retryDelayMs !== undefined && {
            baseDelayMs: retryDelayMs,
            maxDelayMs: retryDelayMs,
          }),
        },
      })),
    };
    const created = await tenant.owner.call('POST', base, { name: 'Test', definition });
    const workflow = `${base}/${field(created.body, 'id')}`;
    const match = { 'if-match': '"1"' };
    const published = await tenant.owner.call('POST', `${workflow}/publish`, undefined, match);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const runs: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const key = { 'idempotency-key': randomUUID() };
      const started = await tenant.owner.call('POST', `${workflow}/runs`, { input }, key);
      assert.equal(started.status, 202, JSON.stringify(started.body));
      runs.push(field(started.body, 'id'));
    }
    return runs;
  }

  /** Controls a run through the API, as the tenant's owner. */
  control(
    tenant: TestTenant,
    run: string,
    control: RunControl,
    body: object = {},
  ): Promise<Answer> {
    return tenant.owner.call('POST', `/tenants/${tenant.id}/runs/${run}/${control}`, body);
  }

  cancel(tenant: TestTenant, run: string, body?: object): Promise<Answer> {
    return this.control(tenant, run, 'cancel', body);
  }

  /** Queues two calls behind the tenant's lock in the given order, then lets them run. */
  async inOrder<A, B>(tenant: TestTenant, first: Queued<A>, second: Queued<B>): Promise<[A, B]> {
    const waiting = async (name: string) =>
      (
        await this.api.database.admin(
          `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`,
          [`%relay.${name}%`],
        )
      ).rows[0];
    const calls = await withTenant(this.api.pool, tenant.id, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      const a = first[1]();
      await waitFor(`${first[0]} to wait`, () => waiting(first[0]), 400);
      const b = second[1]();
      await waitFor(`${second[0]} to wait`, () => waiting(second[0]), 400);
      return { a, b }; // Wrapped, so that the lock is released before they are awaited.
    });
    return Promise.all([calls.a, calls.b]);
  }

  /** Hides work left by earlier tests, so that claims return only new tasks. */
  async hideOldWork(): Promise<void> {
    await this.api.database.admin('UPDATE relay.task_runs SET claimable = false');
  }

  claim(
    workerId: string,
    slots = 10,
    leaseMs = 30_000,
    handlers: readonly { type: string; version: number }[] = demoHandlers,
  ): Promise<readonly ClaimedTask[]> {
    return this.queue.claim({ workerId, handlers, slots, leaseMs });
  }

  succeed(workerId: string, task: ClaimedTask) {
    return this.queue.complete(workerId, task, {
      next: 'SUCCEEDED',
      output: { from: task.nodeId },
    });
  }

  fail(workerId: string, task: ClaimedTask) {
    const error = { code: 'PERMANENT', message: 'no' } as const;
    return this.queue.complete(workerId, task, { next: 'FAILED', error });
  }

  /** Node IDs and their task states. */
  async states(run: string): Promise<Record<string, string>> {
    const tasks = await this.api.database.admin(
      'SELECT node_id, state FROM relay.task_runs WHERE run_id = $1 ORDER BY node_index',
      [run],
    );
    return Object.fromEntries(
      tasks.rows.map((row) => [String(row['node_id']), String(row['state'])]),
    );
  }

  async runStatus(run: string): Promise<string> {
    const found = await this.api.database.admin(
      'SELECT status FROM relay.workflow_runs WHERE id = $1',
      [run],
    );
    return String(found.rows[0]?.['status']);
  }

  async events(run: string): Promise<string[]> {
    const events = await this.api.database.admin(
      `SELECT type || coalesce(' ' || (payload ->> 'nodeId'), '') AS event
       FROM relay.run_events WHERE run_id = $1 ORDER BY seq`,
      [run],
    );
    return events.rows.map((row) => String(row['event']));
  }

  /** Everything the engine may change, for proving that nothing did. */
  async snapshot(): Promise<unknown> {
    const tables = ['tenant_runtime', 'workflow_runs', 'task_runs', 'task_attempts', 'run_events'];
    const parts = tables.map(
      (table) => `(SELECT md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), ''))
        FROM relay.${table} t) AS ${table}`,
    );
    return (await this.api.database.admin(`SELECT ${parts.join(', ')}`)).rows;
  }

  /** Compares every counter with the rows it summarizes, for all tenants. */
  async assertConsistent(): Promise<void> {
    for (const [name, query] of Object.entries(consistencyChecks)) {
      assert.deepEqual((await this.api.database.admin(query)).rows, [], name);
    }
  }
}
