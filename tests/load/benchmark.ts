import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { database as settings, whole } from './benchmark-settings.ts';
import { describeComputer, watchProcessor } from './computer.ts';
import { measure, nodes, taskMs, type Measurement } from './scenario.ts';
import { spread } from './statistics.ts';
import { System } from './system.ts';

// Measures a fixed workload, each time on a new database, and keeps everything it saw:
//   npm run benchmark -- --workers 1,2,4 --rate 50 --seconds 20 --tenants 50 --repeat 3 --name x
//
// `--setting name=value` changes a setting of PostgreSQL, also several times.
//
// `--noisy 200` adds one tenant that starts 200 runs per second. The table shows the others.
// `--fresh` measures the first minute of a new database, before it has statistics.
//
// With several numbers of workers, they take turns. So a computer that gets slower over time
// does not favour one of them. It fails if an accepted run is lost or finished wrongly.

const { values: options } = parseArgs({
  options: {
    name: { type: 'string', default: 'benchmark' },
    workers: { type: 'string', default: '4' },
    tenants: { type: 'string', default: '50' },
    rate: { type: 'string', default: '50' },
    seconds: { type: 'string', default: '20' },
    'warm-up': { type: 'string', default: '5' },
    repeat: { type: 'string', default: '3' },
    noisy: { type: 'string', default: '0' },
    fresh: { type: 'boolean', default: false },
    setting: { type: 'string', multiple: true, default: [] },
  },
});
assert.match(options.name, /^[a-z0-9-]{1,40}$/, '--name may have small letters, digits and -');
const workerCounts = options.workers.split(',').map((text) => whole('workers', text));
const load = {
  tenants: whole('tenants', options.tenants),
  rate: whole('rate', options.rate),
  seconds: whole('seconds', options.seconds),
  warmUpSeconds: whole('warm-up', options['warm-up']),
  fresh: options.fresh,
  ...(options.noisy !== '0' && { noisyRate: whole('noisy', options.noisy) }),
};
const repetitions = whole('repeat', options.repeat);

const database = { ...settings, settings: [...settings.settings, ...options.setting] };

const print = (line: string): void => void process.stdout.write(`${line}\n`);
const computer = await describeComputer();
print(`${computer.processor}, ${computer.memoryGb} GB, Node ${computer.node}`);
print(`commit ${computer.commit}${computer.uncommittedChanges ? ' with changes' : ''}`);
if (computer.otherContainers > 0) print(`${computer.otherContainers} other containers run`);
print(
  `${load.rate} runs/s for ${load.seconds} s, ${nodes.length} tasks of ${taskMs} ms per run, ` +
    `${load.tenants} tenants, 2 schedulers, 1 API\n`,
);

const startedAt = new Date();
const results: { workers: number; repetition: number; measured: Measurement }[] = [];
for (let repetition = 1; repetition <= repetitions; repetition += 1) {
  for (const workers of workerCounts) {
    const busy = watchProcessor();
    await delay(3_000);
    const busyBefore = busy();
    const system = await System.start(workers, database, async ({ api }) => {
      await api.database.admin('CREATE EXTENSION pg_stat_statements');
    });
    try {
      const measured = await measure(system, load, busyBefore);
      results.push({ workers, repetition, measured });
      const { tasksPerSecond, startMs, dispatchMs, conditions } = measured;
      print(
        `${workers} workers, ${repetition} of ${repetitions}: ${tasksPerSecond} tasks/s, ` +
          `start p95 ${startMs.p95} ms, dispatch p95 ${dispatchMs.p95} ms, ` +
          `processor ${Math.round(conditions.busyDuring * 100)}% busy`,
      );
      if (Object.keys(measured.refused).length > 0) {
        print(`  refused or not sent: ${JSON.stringify(measured.refused)}`);
      }
      if (measured.noisy) print(`  the noisy tenant: ${JSON.stringify(measured.noisy)}`);
      for (const warning of measured.warnings) print(`  warning: ${warning}`);
    } finally {
      await system.stop();
    }
  }
}

const numbers: Record<string, (measured: Measurement) => number> = {
  'accepted starts/s': ({ acceptedPerSecond }) => acceptedPerSecond,
  'tasks/s': ({ tasksPerSecond }) => tasksPerSecond,
  'start p50, ms': ({ startMs }) => startMs.p50,
  'start p95, ms': ({ startMs }) => startMs.p95,
  'start p99, ms': ({ startMs }) => startMs.p99,
  'dispatch p50, ms': ({ dispatchMs }) => dispatchMs.p50,
  'dispatch p95, ms': ({ dispatchMs }) => dispatchMs.p95,
  'dispatch p99, ms': ({ dispatchMs }) => dispatchMs.p99,
  'mean claim, ms': ({ meanClaimMs }) => meanClaimMs,
  'estimated lock wait, ms': ({ estimatedLockWaitMs }) => estimatedLockWaitMs,
  'processors, database': ({ processors }) => processors['database'] ?? NaN,
  'processors, all workers': ({ processors }) =>
    Object.entries(processors)
      .filter(([name]) => name.startsWith('worker-'))
      .reduce((sum, [, used]) => sum + used, 0),
  'refused or not sent': ({ refused }) => Object.values(refused).reduce((a, b) => a + b, 0),
};
print(`\n| Median (lowest to highest) | ${workerCounts.map((n) => `${n} workers`).join(' | ')} |`);
print(`|---|${workerCounts.map(() => '---|').join('')}`);
for (const [name, read] of Object.entries(numbers)) {
  const cells = workerCounts.map((count) => {
    const { median, min, max } = spread(
      results.filter(({ workers }) => workers === count).map(({ measured }) => read(measured)),
    );
    return `${median} (${min} to ${max})`;
  });
  print(`| ${name} | ${cells.join(' | ')} |`);
}

const folder = 'artifacts/benchmarks';
await mkdir(folder, { recursive: true });
const stamp = startedAt.toISOString().replace(/[-:]|\.\d+/g, '');
const file = `${folder}/${stamp}-${options.name}.json`;
const report = { startedAt, computer, database, load, nodes, results };
await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
print(`\nEvery accepted run finished correctly. Raw results: ${file}`);
