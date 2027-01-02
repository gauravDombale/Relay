import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { waitFor, type TestEngine, type TestNode, type TestTenant } from '../support/engine.ts';
import { onBattery, swapped, watchProcessor } from './computer.ts';
import { observe } from './observer.ts';
import { histogram, metric, summarize, warnings } from './statistics.ts';
import type { System } from './system.ts';

const maxInFlight = 200;
const work = { durationMs: 50 };
const body = { $ref: { from: 'node', node: 'fetch', path: ['body'] } };
/** The declared workload of docs/performance/capacity-model.md: one task, then three, then one. */
export const nodes: TestNode[] = [
  {
    id: 'fetch',
    type: 'demo.fetch',
    config: work,
    input: { url: { $ref: { from: 'run', path: ['url'] } } },
  },
  ...['x', 'y', 'z'].map((id) => ({ id, dependsOn: ['fetch'], config: work, input: { body } })),
  { id: 'notify', type: 'demo.notify', dependsOn: ['x', 'y', 'z'], config: work },
];
export const taskMs = work.durationMs;
export const input = { url: 'x'.repeat(1_000) };

export interface Load {
  readonly tenants: number;
  /** Runs per second. They are sent on time, whether or not earlier ones were answered. */
  readonly rate: number;
  readonly seconds: number;
  /** The same load before it, which is not measured. */
  readonly warmUpSeconds: number;
  /** Measures the first minute of a new database, before PostgreSQL knows anything about its rows. */
  readonly fresh?: boolean;
  /** Runs per second of one more tenant, whose own results are kept apart. */
  readonly noisyRate?: number;
}

export interface Target {
  readonly tenant: string;
  /** The run that was made while preparing. */
  readonly run: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Publishes the workflow in a tenant, and returns how to start it over HTTP. */
export async function prepare(
  engine: TestEngine,
  tenant: TestTenant,
  origin: string,
): Promise<Target> {
  const [first = ''] = await engine.runs(tenant, nodes, 1, input);
  const run = await engine.api.database.admin(
    'SELECT workflow_id FROM relay.workflow_runs WHERE id = $1',
    [first],
  );
  const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, ['run:read', 'run:write']);
  return {
    tenant: tenant.id,
    run: first,
    url: `${origin}/api/v1/tenants/${tenant.id}/workflows/${String(run.rows[0]?.['workflow_id'])}/runs`,
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
  };
}

interface Sent {
  readonly accepted: string[];
  /** From the moment a run was due, so a slow server cannot hide by delaying the generator. */
  readonly latencies: number[];
  readonly lateness: number[];
  readonly refused: Record<string, number>;
  readonly seconds: number;
}

export async function send(
  targets: readonly Target[],
  rate: number,
  seconds: number,
): Promise<Sent> {
  const accepted: string[] = [];
  const latencies: number[] = [];
  const lateness: number[] = [];
  const refused: Record<string, number> = {};
  const refuse = (reason: string): void => {
    refused[reason] = (refused[reason] ?? 0) + 1;
  };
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
      latencies.push(performance.now() - dueAt);
      accepted.push(run.id);
    } catch {
      refuse('no answer');
    }
  };
  const inFlight = new Set<Promise<void>>();
  const beganAt = performance.now();
  for (let index = 0; index < seconds * rate; index += 1) {
    const dueAt = beganAt + (index * 1_000) / rate;
    const pause = dueAt - performance.now();
    if (pause > 0) await delay(pause);
    lateness.push(Math.max(0, performance.now() - dueAt));
    const target = targets[index % targets.length] ?? assert.fail();
    if (inFlight.size >= maxInFlight) {
      refuse('not sent');
      continue;
    }
    const request = startOne(target, dueAt).finally(() => inFlight.delete(request));
    inFlight.add(request);
  }
  await Promise.all(inFlight);
  const took = (performance.now() - beganAt) / 1_000;
  return { accepted, latencies, lateness, refused, seconds: Math.max(took, seconds) };
}

export const allFinished = (engine: TestEngine) =>
  waitFor(
    'all runs to finish',
    async () => {
      const open = await engine.api.database.admin(
        'SELECT 1 FROM relay.workflow_runs WHERE finished_at IS NULL LIMIT 1',
      );
      if (open.rows.length === 0) return true;
      await delay(200);
      return undefined;
    },
    120_000,
  );

/** Every accepted run exists and succeeded, with each task accepted exactly once. */
export async function verify(engine: TestEngine, accepted: readonly string[], tasksPerRun: number) {
  assert.ok(accepted.length > 0, 'no run was accepted, so nothing was measured');
  const outcome = await engine.api.database.admin(
    `SELECT count(DISTINCT r.id)::integer AS runs,
       count(DISTINCT r.id) FILTER (WHERE r.status = 'SUCCEEDED')::integer AS succeeded,
       count(*) FILTER (WHERE a.outcome = 'SUCCEEDED')::integer AS tasks,
       count(a.task_id)::integer AS attempts,
       extract(epoch FROM max(a.finished_at) - min(a.started_at))::float8 AS seconds
     FROM relay.workflow_runs r LEFT JOIN relay.task_attempts a ON a.run_id = r.id
     WHERE r.id = ANY ($1)`,
    [accepted],
  );
  const { runs, succeeded, tasks, attempts, seconds } = outcome.rows[0] ?? {};
  assert.equal(runs, accepted.length, 'an accepted run is missing');
  assert.equal(succeeded, accepted.length, 'an accepted run did not succeed');
  assert.equal(tasks, accepted.length * tasksPerRun, 'each task must be accepted once');
  await engine.assertConsistent();
  return { tasks, repeated: Number(attempts) - tasks, seconds: Number(seconds) };
}

/** Sum and count of the time for successful claims, over all workers. */
async function claimTime(system: System): Promise<{ sum: number; count: number }> {
  const total = { sum: 0, count: 0 };
  for (const { service, metrics } of system.programs) {
    if (service !== 'worker') continue;
    const page = await (await fetch(metrics)).text();
    for (const part of ['sum', 'count'] as const) {
      const name = `relay_worker_claim_seconds_${part}{result="claimed"}`;
      // Absent until the first claim.
      total[part] += page.includes(name) ? metric(page, name) : 0;
    }
  }
  return total;
}

/** Bytes written to the write-ahead log so far, and bytes stored in Relay's tables and indexes. */
export async function storage(engine: TestEngine): Promise<{ wal: number; stored: number }> {
  const found = await engine.api.database.admin(
    `SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), '0/0')::float8 AS wal,
       (SELECT sum(pg_total_relation_size(c.oid)) FROM pg_class c
        WHERE c.relnamespace = 'relay'::regnamespace AND c.relkind = 'r')::float8 AS stored`,
  );
  const { wal, stored } = found.rows[0] ?? {};
  return { wal: Number(wal), stored: Number(stored) };
}

const round = (value: number, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

/** Puts a load on the system, waits until all work is done, checks it, and returns what it saw. */
export async function measure(system: System, load: Load, busyBefore = 0) {
  const { engine } = system;
  const admin = (text: string, values?: unknown[]) => engine.api.database.admin(text, values);
  const targets: Target[] = [];
  for (let index = 0; index < load.tenants; index += 1) {
    targets.push(await prepare(engine, await engine.tenant(), system.origin));
  }
  const noisy =
    load.noisyRate === undefined
      ? undefined
      : await prepare(engine, await engine.tenant(), system.origin);
  // The runs made while preparing warm up every program a little. This does the rest.
  if (load.warmUpSeconds > 0) await send(targets, load.rate, load.warmUpSeconds);
  await allFinished(engine);
  // PostgreSQL does this by itself, within a minute. Until then it may read all rows of a tenant to
  // find one, and the result would depend on when that minute ends.
  if (load.fresh !== true) await admin('ANALYZE');

  const statements =
    (await admin(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`)).rows.length >
    0;
  if (statements) await admin('SELECT pg_stat_statements_reset()');
  const before = { claims: await claimTime(system), storage: await storage(engine) };
  const swappedBefore = await swapped();
  const busy = watchProcessor();
  const stop = await observe(system);
  const [sent, flood] = await Promise.all([
    send(targets, load.rate, load.seconds),
    noisy && send([noisy], load.noisyRate ?? 0, load.seconds),
  ]);
  const busyDuring = busy();
  const observed = await stop();
  const swappedMb = ((await swapped()) - swappedBefore) / 2 ** 20;
  await allFinished(engine);
  const calls = statements
    ? await admin(
        `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 120) AS statement,
           calls::integer, round(mean_exec_time::numeric, 2)::float8 AS "meanMs",
           round(total_exec_time)::integer AS "totalMs"
         FROM pg_stat_statements JOIN pg_roles r ON r.oid = userid
         WHERE r.rolname LIKE 'relay_%' ORDER BY total_exec_time DESC LIMIT 25`,
      )
    : undefined;
  system.assertHealthy();
  const all = [...sent.accepted, ...(flood?.accepted ?? [])];
  const done = await verify(engine, all, nodes.length);

  // From the event that made a task ready until the start of its first attempt.
  const waits = async (runs: readonly string[]): Promise<number[]> => {
    const found = await admin(
      `SELECT (extract(epoch FROM a.started_at - coalesce(e.at, r.created_at)) * 1000)::float8 AS ms
     FROM relay.task_attempts a
     JOIN relay.workflow_runs r ON r.id = a.run_id
     LEFT JOIN relay.run_events e ON e.run_id = a.run_id AND e.type = 'TASK_READY'
       AND e.payload ->> 'taskId' = a.task_id::text
     WHERE a.attempt_no = 1 AND a.run_id = ANY ($1)`,
      [runs],
    );
    return found.rows.map(({ ms }) => Number(ms));
  };
  const delays = await waits(sent.accepted);
  const after = { claims: await claimTime(system), storage: await storage(engine) };
  const claimCount = after.claims.count - before.claims.count;
  const perRun = (bytes: number): number => round(bytes / all.length / 1_024);
  // Little's law: the mean wait is the mean number of waiting requests divided by their rate.
  const locksPerSecond = (all.length + done.tasks + claimCount) / sent.seconds;
  const conditions = {
    busyBefore,
    busyDuring,
    swappedMb,
    lateness: summarize(sent.lateness),
    notSent: (sent.refused['not sent'] ?? 0) + (flood?.refused['not sent'] ?? 0),
    onBattery: await onBattery(),
  };
  return {
    acceptedPerSecond: round(sent.accepted.length / sent.seconds),
    refused: sent.refused,
    startMs: summarize(sent.latencies),
    tasksPerSecond: round(done.tasks / done.seconds),
    dispatchMs: summarize(delays),
    tasksPerClaim: round(done.tasks / claimCount),
    meanClaimMs: round(((after.claims.sum - before.claims.sum) / claimCount) * 1_000),
    estimatedLockWaitMs: round((observed.meanWaitingForLock / locksPerSecond) * 1_000),
    storedKbPerRun: perRun(after.storage.stored - before.storage.stored),
    walKbPerRun: perRun(after.storage.wal - before.storage.wal),
    runs: all.length,
    tasks: done.tasks,
    repeatedAttempts: done.repeated,
    ...(flood && {
      noisy: {
        acceptedPerSecond: round(flood.accepted.length / flood.seconds),
        refused: flood.refused,
        startMs: summarize(flood.latencies),
        dispatchMs: summarize(await waits(flood.accepted)),
      },
    }),
    conditions,
    warnings: warnings(conditions),
    ...observed,
    ...(calls && { statements: calls.rows }),
    startHistogramMs: histogram(sent.latencies),
    dispatchHistogramMs: histogram(delays),
  };
}
export type Measurement = Awaited<ReturnType<typeof measure>>;
