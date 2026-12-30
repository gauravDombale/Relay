import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, it, type TestContext } from 'node:test';
import {
  createRecoveryQueue,
  createScheduleQueue,
  withTenant,
  withTransaction,
} from '@relay/persistence';
import { Scheduler } from '@relay/scheduler/scheduler';
import { createRegistry } from '@relay/task-sdk';
import { createLogger, Tracing } from '@relay/telemetry';
import { demoHandlers } from '@relay/worker/handlers';
import { Worker } from '@relay/worker/worker';
import { field } from '../support/api.ts';
import { TestCollector, type ReceivedSpan } from '../support/collector.ts';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';
import {
  environment,
  freePort,
  services,
  startProcess,
  type RunningProcess,
  type Service,
} from '../support/processes.ts';

const hostile = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const canary = 'canary-5e1f09';
let collector: TestCollector;
let engine: TestEngine;
let tenant: TestTenant;
let logs = '';
const logger = createLogger({
  service: 'test',
  level: 'info',
  destination: { write: (line: string) => void (logs += line) },
});
const traced = (service: string) =>
  new Tracing({ service, endpoint: collector.url, limits: { sendEveryMs: 20 } });

before(async () => {
  collector = await TestCollector.start();
  engine = await TestEngine.start({ tracing: traced('api') });
});
after(async () => {
  await engine.stop();
  await collector.stop();
});
beforeEach(async () => {
  collector.answer = undefined;
  await engine.hideOldWork();
  tenant = await engine.tenant();
  logs = '';
});
afterEach(async () => {
  await engine.assertConsistent();
});

const admin = async (text: string, values: unknown[] = []) =>
  (await engine.api.database.admin(text, values)).rows;
const storedTrace = async (run: string): Promise<string | null> => {
  const [row] = await admin('SELECT trace_context FROM relay.workflow_runs WHERE id = $1', [run]);
  assert.ok(row);
  const value = row['trace_context'];
  return typeof value === 'string' ? value : null;
};
const traceOf = async (run: string): Promise<string> =>
  (await storedTrace(run))?.split('-')[1] ?? assert.fail('the run has no trace');

function startWorker(t: TestContext): void {
  const tracing = traced('worker');
  const worker = new Worker({
    workerId: randomUUID(),
    queue: engine.queue,
    registry: createRegistry(demoHandlers),
    logger,
    tracing,
    concurrency: 5,
    leaseMs: 30_000,
    heartbeatMs: 10_000,
    pollMs: { min: 10, max: 50 },
    drainMs: 5_000,
  });
  worker.start();
  t.after(() => worker.stop());
}
const newScheduler = (): Scheduler =>
  new Scheduler({
    queue: createRecoveryQueue(engine.schedulerPool),
    schedules: createScheduleQueue(engine.schedulerPool),
    logger,
    tracing: traced('scheduler'),
    sweepMs: 20,
    reconcileMs: 1_000,
    ...engine.retention(),
    random: () => 0,
  });
function runScheduler(t: TestContext): void {
  const scheduler = newScheduler();
  scheduler.start();
  t.after(() => scheduler.stop());
}
const finished = (run: string) =>
  waitFor('the run to finish', async () => {
    const status = await engine.runStatus(run);
    return status === 'SUCCEEDED' || status === 'FAILED' ? status : undefined;
  });
/** The spans of one trace, once this many have arrived, in the order they began. */
const spansOf = (trace: string, count: number): Promise<ReceivedSpan[]> =>
  waitFor(`${count} spans`, () => {
    const found = collector.spans.filter(({ traceId }) => traceId === trace);
    found.sort((a, b) => a.startedAt - b.startedAt);
    return Promise.resolve(found.length >= count ? found : undefined);
  });
const start = async (nodes: readonly TestNode[], input: object = {}): Promise<string> =>
  (await engine.runs(tenant, nodes, 1, input))[0] ?? assert.fail();
const flaky: TestNode = { id: 'flaky', retryDelayMs: 100, config: { failFirstAttempts: 1 } };
const entries = (text: string): Record<string, unknown>[] =>
  text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe('one trace', () => {
  it('shows a run from the request to its last attempt, also after a retry', async (t) => {
    startWorker(t);
    runScheduler(t);
    const run = await start([flaky, { id: 'last', dependsOn: ['flaky'] }]);
    assert.equal(await finished(run), 'SUCCEEDED');
    const trace = await traceOf(run);
    const [request, ...attempts] = await spansOf(trace, 4);
    assert.ok(request);
    assert.equal(request.service, 'relay-api');
    assert.equal(request.parentSpanId, undefined);
    assert.equal(request.name, 'POST /api/v1/tenants/:tenantId/workflows/:workflowId/runs');
    assert.partialDeepStrictEqual(request.attributes, {
      'relay.run_id': run,
      'relay.tenant_id': tenant.id,
      'http.response.status_code': 202,
    });
    assert.deepEqual(
      attempts.map(({ service, failed, parentSpanId, attributes }) => [
        service,
        attributes['relay.node_id'],
        attributes['relay.attempt'],
        attributes['relay.result'],
        failed,
        parentSpanId,
      ]),
      [
        ['relay-worker', 'flaky', 1, 'RETRY_WAIT', true, request.spanId],
        ['relay-worker', 'flaky', 2, 'SUCCEEDED', false, request.spanId],
        ['relay-worker', 'last', 1, 'SUCCEEDED', false, request.spanId],
      ],
    );
    assert.equal(attempts[0]?.attributes['relay.code'], 'TRANSIENT');
    // The same ID is in the logs, next to the IDs of the run and of the request.
    const api = entries(engine.api.logs()).filter(({ traceId }) => traceId === trace);
    assert.equal(api.length, 1);
    assert.equal(api[0]?.['requestId'], request.attributes['relay.request_id']);
    const worker = entries(logs).filter(
      ({ runId, attempt }) => runId === run && attempt !== undefined,
    );
    assert.ok(worker.length >= 3);
    for (const entry of worker) assert.equal(entry['traceId'], trace);
  });

  it('shows an attempt whose worker disappeared', async (t) => {
    const run = await start([{ id: 'a', maxAttempts: 2, retryDelayMs: 100 }]);
    const [lost] = await engine.claim(randomUUID(), 1, 100);
    assert.ok(lost);
    assert.equal(lost.trace, await storedTrace(run));
    runScheduler(t);
    await waitFor('the recovery', async () =>
      (await engine.states(run))['a'] === 'RUNNING' ? undefined : true,
    );
    startWorker(t);
    assert.equal(await finished(run), 'SUCCEEDED');
    const trace = await traceOf(run);
    const spans = await spansOf(trace, 3);
    // Not by order: its start comes from the database's clock, which can differ a little.
    const first = spans.find(({ service }) => service === 'relay-scheduler') ?? assert.fail();
    const second = spans.find(({ service }) => service === 'relay-worker');
    assert.equal(first.name, 'attempt lost');
    assert.equal(first.failed, true);
    assert.ok(first.endedAt - first.startedAt >= 100, 'it lasts from the claim to the recovery');
    assert.partialDeepStrictEqual(first.attributes, {
      'relay.attempt': 1,
      'relay.code': 'LEASE_EXPIRED',
      'relay.result': 'RETRY_WAIT',
    });
    assert.equal(second?.attributes['relay.attempt'], 2);
    const recovered = entries(logs).find(({ msg }) => msg === 'attempt recovered');
    assert.equal(recovered?.['traceId'], trace);
  });

  for (const late of [false, true])
    it(`begins at the schedule that starts the run${late ? ' late' : ''}`, async (t) => {
      const limitRuns = (count: number) =>
        admin('UPDATE relay.tenant_limits SET max_open_runs = $2 WHERE tenant_id = $1', [
          tenant.id,
          count,
        ]);
      const existing = await start([{ id: 'a' }]);
      await engine.cancel(tenant, existing);
      const [row] = await admin('SELECT workflow_id FROM relay.workflow_runs WHERE id = $1', [
        existing,
      ]);
      const created = await tenant.owner.call('POST', `/tenants/${tenant.id}/schedules`, {
        name: 'S',
        workflowId: row?.['workflow_id'],
        cron: '* * * * *',
        timeZone: 'UTC',
        input: {},
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const schedule = field(created.body, 'id');
      await admin(
        "UPDATE relay.workflow_schedules SET next_fire_at = date_trunc('minute', now()) WHERE id = $1",
        [schedule],
      );
      if (late) {
        // A limit is in the way at first. The run then belongs to the attempt that starts it.
        const open = await start([{ id: 'a' }]);
        await limitRuns(1);
        await newScheduler().fireSchedules();
        assert.match(logs, /"result":"PENDING"/);
        await engine.cancel(tenant, open);
        await admin('UPDATE relay.workflow_schedules SET backlog_retry_at = now() WHERE id = $1', [
          schedule,
        ]);
      }
      await newScheduler().fireSchedules();
      startWorker(t);
      const run = await waitFor('the scheduled run', async () => {
        const [found] = await admin(
          'SELECT last_run_id FROM relay.workflow_schedules WHERE id = $1 AND last_run_id IS NOT NULL',
          [schedule],
        );
        return found === undefined ? undefined : String(found['last_run_id']);
      });
      await finished(run);
      const trace = await traceOf(run);
      const [root, attempt] = await spansOf(trace, 2);
      assert.equal(root?.service, 'relay-scheduler');
      assert.equal(root.attributes['relay.schedule_id'], schedule);
      assert.equal(attempt?.parentSpanId, root.spanId);
      const fired = entries(logs).filter(
        ({ traceId, msg }) => msg === 'schedule fired' && traceId === trace,
      );
      assert.equal(fired.length, 1);
    });

  it('is new for a rerun, and never the one that a client asks for', async () => {
    const run = await start([{ id: 'a' }]);
    await engine.cancel(tenant, run);
    const again = await tenant.owner.call(
      'POST',
      `/tenants/${tenant.id}/runs/${run}/rerun`,
      { mode: 'FULL' },
      { 'idempotency-key': randomUUID(), traceparent: hostile },
    );
    assert.equal(again.status, 202, JSON.stringify(again.body));
    const trace = await traceOf(field(again.body, 'id'));
    assert.notEqual(trace, await traceOf(run));
    assert.notEqual(trace, hostile.split('-')[1]);
    const [root] = await spansOf(trace, 1);
    assert.equal(root?.parentSpanId, undefined);
  });

  it('is found by a claim that began before the run was committed', async () => {
    const worker = randomUUID();
    const first = await start([{ id: 'a' }]);
    const [source] = await admin('SELECT * FROM relay.workflow_runs WHERE id = $1', [first]);
    const context = hostile;
    const { claim, second } = await withTenant(engine.api.pool, tenant.id, async (client) => {
      const created = await client.query<{ run_id: string }>(
        `SELECT run_id FROM relay.start_run($1, 'user', $2, '{owner}', 'request-1', $3, sha256(''), $4,
           '{}', $5)`,
        [tenant.id, tenant.owner.id, randomUUID(), source?.['version_id'], context],
      );
      const claim = engine.claim(worker);
      await waitFor(
        'the claim to wait',
        async () =>
          (
            await admin(
              `SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
               AND query LIKE '%relay.claim_tasks%'`,
            )
          ).length > 0
            ? true
            : undefined,
        400,
      );
      return { claim: { waiting: claim }, second: created.rows[0]?.run_id };
    });
    const tasks = await claim.waiting;
    assert.equal(tasks.length, 2);
    assert.equal(tasks.find(({ runId }) => runId === second)?.trace, context);
    for (const task of tasks) await engine.succeed(worker, task);
  });
});

describe('the stored context', () => {
  const insert = (trace: string | null, signature = 10) =>
    withTenant(engine.api.pool, tenant.id, async (client) => {
      const [version] = await admin(
        'SELECT id FROM relay.workflow_versions WHERE tenant_id = $1 LIMIT 1',
        [tenant.id],
      );
      const values = [tenant.id, tenant.owner.id, randomUUID(), version?.['id'], trace];
      const result = await client.query<{ run_id: string }>(
        `SELECT run_id FROM relay.start_run($1, 'user', $2, '{owner}', 'request-1', $3, sha256(''), $4,
           '{}'${signature === 10 ? ', $5' : ''})`,
        signature === 10 ? values : values.slice(0, 4),
      );
      return result.rows[0]?.run_id ?? assert.fail();
    });

  it('accepts nothing but a context', async () => {
    await start([{ id: 'a' }]);
    const wrong = [
      'x',
      hostile.toUpperCase(),
      `${hostile}\n`,
      `${hostile}-x`,
      `ff${hostile.slice(2)}`,
    ];
    for (const text of wrong) {
      await assert.rejects(insert(text), /workflow_runs_trace_context/, JSON.stringify(text));
    }
    assert.equal(await storedTrace(await insert(hostile)), hostile);
  });

  it('may be missing, as for runs of the previous version', async (t) => {
    await start([{ id: 'a' }]);
    const old = await insert(null, 9);
    assert.equal(await storedTrace(old), null);
    startWorker(t);
    assert.equal(await finished(old), 'SUCCEEDED');
    const span = await waitFor('the span', () =>
      Promise.resolve(collector.spans.find(({ attributes }) => attributes['relay.run_id'] === old)),
    );
    assert.equal(span.parentSpanId, undefined);
  });

  it('does not stay behind in the connection', async () => {
    await start([{ id: 'a' }]);
    assert.equal(await storedTrace(await insert(hostile)), hostile);
    assert.equal(await storedTrace(await insert(null, 9)), null);
  });

  it('leaves the inner claim to the engine alone', async () => {
    await assert.rejects(
      withTransaction(engine.pool, (client) =>
        client.query("SELECT relay.take_tasks(gen_random_uuid(), '{x}', '{1}', 1, 1000)"),
      ),
      /permission denied/,
    );
  });
});

describe('the real programs', () => {
  /** Starts all three, and returns how to start a run and how to stop them. */
  async function launch(t: TestContext, endpoint: string, more: NodeJS.ProcessEnv = {}) {
    const programs = new Map<Service, RunningProcess>();
    let origin = '';
    for (const service of services) {
      const port = await freePort();
      const run = startProcess(service, {
        ...environment(engine.api.database, service, port),
        TRACES_ENDPOINT: endpoint,
        SCHEDULER_SWEEP_MS: '50',
        ...more,
      });
      t.after(() => run.child.kill('SIGKILL'));
      programs.set(service, run);
      if (service === 'api') origin = `http://127.0.0.1:${port}`;
      await waitFor(`the ${service}`, async () => {
        assert.equal(run.child.exitCode, null, run.output());
        const answer = await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => undefined);
        return answer?.status === 200 || undefined;
      });
    }
    // Published by the engine's own API, whose first run is not wanted.
    const nodes = [{ ...flaky, type: 'demo.fetch', input: { url: canary } }];
    const first = await start(nodes);
    await engine.cancel(tenant, first);
    const [row] = await admin('SELECT workflow_id FROM relay.workflow_runs WHERE id = $1', [first]);
    const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:write']);
    const response = await fetch(
      `${origin}/api/v1/tenants/${tenant.id}/workflows/${String(row?.['workflow_id'])}/runs`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ input: { note: canary } }),
      },
    );
    assert.equal(response.status, 202);
    const run = field(await response.json(), 'id');
    const stop = async () => {
      for (const [service, { child, exited, output }] of programs) {
        child.kill('SIGTERM');
        assert.deepEqual(await exited, { code: 0, signal: null }, `${service}: ${output()}`);
      }
    };
    return { run, secret, programs, stop };
  }

  it('share one trace and its ID in their logs, and send no content', async (t) => {
    const { run, secret, programs, stop } = await launch(t, collector.url);
    assert.equal(await finished(run), 'SUCCEEDED');
    await stop(); // The last spans are sent before the end.
    const trace = await traceOf(run);
    const spans = await spansOf(trace, 3);
    assert.deepEqual(
      spans.map(({ service, attributes }) => [service, attributes['relay.attempt']]),
      [
        ['relay-api', undefined],
        ['relay-worker', 1],
        ['relay-worker', 2],
      ],
    );
    for (const service of ['api', 'worker'] as const) {
      assert.ok(programs.get(service)?.output().includes(`"traceId":"${trace}"`), service);
    }
    assert.ok(collector.raw.includes(run));
    assert.ok(!collector.raw.includes(canary));
    assert.ok(!collector.raw.includes(secret));
    assert.ok(!collector.spans.some(({ name }) => name.includes('/health')));
  });

  it('work as before when the collector is away, hangs or refuses (F22)', async (t) => {
    const nowhere = `http://127.0.0.1:${await freePort()}/v1/traces`;
    for (const [state, endpoint, answer] of [
      ['away', nowhere, undefined],
      ['hangs', collector.url, () => undefined],
      [
        'refuses',
        collector.url,
        (response: { writeHead(code: number): { end(): void } }) => {
          response.writeHead(500).end();
        },
      ],
    ] as const) {
      collector.answer = answer;
      const { run, stop } = await launch(t, endpoint);
      assert.equal(await finished(run), 'SUCCEEDED', state);
      const beganAt = performance.now();
      await stop();
      assert.ok(performance.now() - beganAt < 8_000, `${state}: each stops in time`);
    }
  });
});
