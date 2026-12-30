import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { cpus, totalmem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';
import {
  environment,
  freePort,
  startProcess,
  type RunningProcess,
  type Service,
} from '../support/processes.ts';

// A short load check with real programs. Everything shares one computer, including this
// generator, so the numbers show regressions. They do not prove the targets in docs/product.md.
//
// It fails if an accepted run is lost, or is not finished correctly. It does not fail for being
// slow, because that depends on the computer.

const setting = (name: string, fallback: number): number => {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value > 0, `${name} must be a positive integer`);
  return value;
};
const seconds = setting('LOAD_SECONDS', 15);
const rate = setting('LOAD_RATE', 50);
const workerCount = setting('LOAD_WORKERS', 4);
const maxInFlight = 200;

const work = { durationMs: 50 };
const body = { $ref: { from: 'node', node: 'fetch', path: ['body'] } };
/** Five tasks: one, then three at the same time, then one. */
const nodes: TestNode[] = [
  {
    id: 'fetch',
    type: 'demo.fetch',
    config: work,
    input: { url: { $ref: { from: 'run', path: ['url'] } } },
  },
  ...['x', 'y', 'z'].map((id) => ({ id, dependsOn: ['fetch'], config: work, input: { body } })),
  { id: 'notify', type: 'demo.notify', dependsOn: ['x', 'y', 'z'], config: work },
];
const input = { url: 'x'.repeat(1_000) };

interface Target {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

const print = (line: string): void => void process.stdout.write(`${line}\n`);

const engine = await TestEngine.start();
const running: RunningProcess[] = [];

async function launch(service: Service): Promise<string> {
  const port = await freePort();
  const metricsPort = service === 'api' ? await freePort() : port;
  const started = startProcess(service, {
    ...environment(engine.api.database, service, port),
    LOG_LEVEL: 'warn',
    // The generator is one address that sends what many clients would.
    ...(service === 'api' && {
      METRICS_PORT: String(metricsPort),
      REQUESTS_PER_MINUTE: '1000000',
    }),
  });
  running.push(started);
  await waitFor(`the ${service} to become ready`, async () => {
    assert.equal(started.child.exitCode, null, started.output());
    const answer = await fetch(`http://127.0.0.1:${port}/health/ready`).catch(() => undefined);
    return answer?.status === 200 || undefined;
  });
  return `http://127.0.0.1:${service === 'api' ? port : metricsPort}`;
}

/** Publishes the workflow in a tenant, and returns how to start it over HTTP. */
async function prepare(tenant: TestTenant, origin: string): Promise<Target> {
  const [first] = await engine.runs(tenant, nodes, 1, input);
  const run = await engine.api.database.admin(
    'SELECT workflow_id FROM relay.workflow_runs WHERE id = $1',
    [first],
  );
  const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:write']);
  return {
    url: `${origin}/api/v1/tenants/${tenant.id}/workflows/${String(run.rows[0]?.['workflow_id'])}/runs`,
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
  };
}

const percentile = (sorted: readonly number[], share: number): number =>
  Math.round((sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? NaN) * 10) /
  10;

/** Sum and count of one duration metric, over all given programs. */
async function claimTime(origins: readonly string[]): Promise<{ sum: number; count: number }> {
  const total = { sum: 0, count: 0 };
  for (const origin of origins) {
    const text = await (await fetch(`${origin}/metrics`)).text();
    for (const part of ['sum', 'count'] as const) {
      const line = new RegExp(
        `^relay_worker_claim_seconds_${part}\\{result="claimed"\\} (.+)$`,
        'm',
      );
      total[part] += Number(line.exec(text)?.[1] ?? 0);
    }
  }
  return total;
}

/** Bytes written to the write-ahead log so far, and bytes stored in Relay's tables and indexes. */
async function storage(): Promise<{ wal: number; stored: number }> {
  const found = await engine.api.database.admin(
    `SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::float8 AS wal,
       (SELECT sum(pg_total_relation_size(c.oid)) FROM pg_class c
        WHERE c.relnamespace = 'relay'::regnamespace AND c.relkind = 'r')::float8 AS stored`,
  );
  const { wal, stored } = found.rows[0] ?? {};
  return { wal: Number(wal), stored: Number(stored) };
}

/** One heartbeat after another, before the workers start. */
async function heartbeatCost(): Promise<string> {
  const worker = randomUUID();
  await engine.runs(await engine.tenant(), [{ id: 'a' }]);
  const [task] = await engine.claim(worker, 1);
  assert.ok(task);
  const count = 1_000;
  const before = await storage();
  const beganAt = performance.now();
  for (let index = 0; index < count; index += 1) {
    assert.equal((await engine.queue.heartbeat(worker, task, 30_000)).result, 'EXTENDED');
  }
  const ms = (performance.now() - beganAt) / count;
  const bytes = ((await storage()).wal - before.wal) / count;
  await engine.succeed(worker, task);
  return `${ms.toFixed(2)} ms and ${Math.round(bytes)} bytes of write-ahead log`;
}

async function scenario(tenantCount: number, origin: string, workers: readonly string[]) {
  const tenants: TestTenant[] = [];
  const targets: Target[] = [];
  for (let index = 0; index < tenantCount; index += 1) {
    const tenant = await engine.tenant();
    tenants.push(tenant);
    targets.push(await prepare(tenant, origin));
  }
  const ids = tenants.map(({ id }) => id);
  const allFinished = () =>
    waitFor(
      'all runs to finish',
      async () => {
        const open = await engine.api.database.admin(
          `SELECT count(*)::integer AS count FROM relay.workflow_runs
           WHERE tenant_id = ANY ($1) AND finished_at IS NULL`,
          [ids],
        );
        if (open.rows[0]?.['count'] === 0) return true;
        await delay(200);
        return undefined;
      },
      60_000,
    );
  await allFinished(); // The runs made while preparing also warm up every program.
  const claimsBefore = await claimTime(workers);
  const storageBefore = await storage();

  const accepted: string[] = [];
  const latencies: number[] = [];
  const refused: Record<string, number> = {};
  const refuse = (reason: string): void => {
    refused[reason] = (refused[reason] ?? 0) + 1;
  };
  const inFlight = new Set<Promise<void>>();
  let samples = 0;
  let waiting = 0;
  let sending = true;

  const startOne = async (target: Target, dueAt: number): Promise<void> => {
    try {
      const answer = await fetch(target.url, {
        method: 'POST',
        headers: { ...target.headers, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(10_000),
      });
      const run = (await answer.json()) as { id: string };
      if (answer.status !== 202) {
        refuse(String(answer.status));
        return;
      }
      // From the moment it was due, so a slow server cannot hide by delaying the generator.
      latencies.push(performance.now() - dueAt);
      accepted.push(run.id);
    } catch {
      refuse('no answer');
    }
  };
  const sampleLocks = async (): Promise<void> => {
    while (sending) {
      const found = await engine.api.database.admin(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
         WHERE wait_event_type = 'Lock' AND usename LIKE 'relay_%'`,
      );
      samples += 1;
      waiting += Number(found.rows[0]?.['count']);
      await delay(100);
    }
  };

  const total = seconds * rate;
  const sampler = sampleLocks();
  const beganAt = performance.now();
  for (let index = 0; index < total; index += 1) {
    const dueAt = beganAt + (index * 1_000) / rate;
    const pause = dueAt - performance.now();
    if (pause > 0) await delay(pause);
    const target = targets[index % targets.length] ?? assert.fail();
    if (inFlight.size >= maxInFlight) {
      refuse('not sent');
      continue;
    }
    const request = startOne(target, dueAt).finally(() => inFlight.delete(request));
    inFlight.add(request);
  }
  await Promise.all(inFlight);
  const sentSeconds = (performance.now() - beganAt) / 1_000;
  sending = false;
  await sampler;
  await allFinished();

  // Every accepted run exists and succeeded, with each task accepted exactly once.
  const outcome = await engine.api.database.admin(
    `SELECT count(DISTINCT r.id)::integer AS runs,
       count(DISTINCT r.id) FILTER (WHERE r.status = 'SUCCEEDED')::integer AS succeeded,
       count(*) FILTER (WHERE a.outcome = 'SUCCEEDED')::integer AS tasks,
       count(*)::integer AS attempts,
       extract(epoch FROM max(a.finished_at) - min(a.started_at))::float8 AS seconds
     FROM relay.workflow_runs r JOIN relay.task_attempts a ON a.run_id = r.id
     WHERE r.id = ANY ($1)`,
    [accepted],
  );
  const { runs, succeeded, tasks, attempts, seconds: busySeconds } = outcome.rows[0] ?? {};
  assert.equal(runs, accepted.length, 'an accepted run is missing');
  assert.equal(succeeded, accepted.length, 'an accepted run did not succeed');
  assert.equal(tasks, accepted.length * nodes.length, 'each task must be accepted once');
  await engine.assertConsistent();

  // From the event that made a task ready until the start of its first attempt.
  const dispatch = await engine.api.database.admin(
    `SELECT (extract(epoch FROM a.started_at - coalesce(e.at, r.created_at)) * 1000)::float8 AS ms
     FROM relay.task_attempts a
     JOIN relay.workflow_runs r ON r.id = a.run_id
     LEFT JOIN relay.run_events e ON e.run_id = a.run_id AND e.type = 'TASK_READY'
       AND e.payload ->> 'taskId' = a.task_id::text
     WHERE a.attempt_no = 1 AND a.run_id = ANY ($1)`,
    [accepted],
  );
  const delays = dispatch.rows.map(({ ms }) => Number(ms)).sort((a, b) => a - b);
  latencies.sort((a, b) => a - b);
  const claims = await claimTime(workers);
  const storageAfter = await storage();
  const perRun = (bytes: number): number => Math.round((bytes / accepted.length / 1_024) * 10) / 10;
  const claimCount = claims.count - claimsBefore.count;
  // Little's law: the mean wait is the mean number of waiting requests divided by their rate.
  const locksPerSecond = (accepted.length + tasks + claimCount) / sentSeconds;
  const meanWaiting = waiting / samples;
  return {
    tenants: tenantCount,
    'accepted starts/s': Math.round((accepted.length / sentSeconds) * 10) / 10,
    'refused or not sent': JSON.stringify(refused),
    'start ms p50/p95/p99': [0.5, 0.95, 0.99].map((p) => percentile(latencies, p)).join(' / '),
    'tasks/s': Math.round(tasks / Number(busySeconds)),
    'dispatch ms p50/p95/p99': [0.5, 0.95, 0.99].map((p) => percentile(delays, p)).join(' / '),
    'tasks per claim': Math.round((tasks / claimCount) * 10) / 10,
    'mean claim ms': Math.round(((claims.sum - claimsBefore.sum) / claimCount) * 10_000) / 10,
    'mean requests waiting for a lock': Math.round(meanWaiting * 100) / 100,
    'estimated mean lock wait ms': Math.round((meanWaiting / locksPerSecond) * 10_000) / 10,
    'KB stored per run': perRun(storageAfter.stored - storageBefore.stored),
    'KB of write-ahead log per run': perRun(storageAfter.wal - storageBefore.wal),
    'repeated attempts': Number(attempts) - tasks,
  };
}

try {
  const heartbeat = await heartbeatCost();
  const origin = await launch('api');
  await Promise.all([launch('scheduler'), launch('scheduler')]);
  const workers = await Promise.all(Array.from({ length: workerCount }, () => launch('worker')));
  const cpu = cpus();
  print(
    `${cpu[0]?.model}, ${cpu.length} CPUs, ${Math.round(totalmem() / 2 ** 30)} GB, Node ${process.version}`,
  );
  print(
    `${rate} runs/s for ${seconds} s, ${nodes.length} tasks of ${work.durationMs} ms per run, ` +
      `${workerCount} workers, 2 schedulers, 1 API\n`,
  );
  print(`one heartbeat: ${heartbeat}\n`);
  for (const tenantCount of [1, 50]) {
    for (const [name, value] of Object.entries(await scenario(tenantCount, origin, workers))) {
      print(`${name.padEnd(34)} ${String(value)}`);
    }
    print('');
  }
  for (const { output } of running) {
    assert.ok(!output().includes('inconsistent state'), output().slice(-2_000));
  }
  print('Every accepted run finished, and every counter agrees with its rows.');
} finally {
  for (const { child } of running) child.kill('SIGTERM');
  await Promise.all(running.map(({ exited }) => exited));
  await engine.stop();
}
