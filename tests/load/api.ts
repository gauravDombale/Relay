import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { database, whole } from './benchmark-settings.ts';
import { describeComputer, onBattery, swapped, watchProcessor } from './computer.ts';
import { allFinished, input, nodes, prepare, send, verify, type Target } from './scenario.ts';
import { System } from './system.ts';

// Measures the API with k6, while workers execute what it starts:
//   npm run benchmark:api -- --starts 50 --reads 200 --seconds 60 --name x
//
// It fails if an accepted run is lost or finished wrongly, or if the database holds a run that
// nobody was told about.

const image =
  'grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276';
const { values: options } = parseArgs({
  options: {
    name: { type: 'string', default: 'api' },
    starts: { type: 'string', default: '50' },
    reads: { type: 'string', default: '200' },
    seconds: { type: 'string', default: '60' },
    workers: { type: 'string', default: '4' },
    tenants: { type: 'string', default: '50' },
  },
});
assert.match(options.name, /^[a-z0-9-]{1,40}$/, '--name may have small letters, digits and -');
const load = {
  starts: whole('starts', options.starts),
  reads: whole('reads', options.reads),
  seconds: whole('seconds', options.seconds),
  workers: whole('workers', options.workers),
  tenants: whole('tenants', options.tenants),
};
const isMac = process.platform === 'darwin';
/** On macOS, containers run in a virtual machine and reach the computer by this name. */
const reachable = (url: string) => (isMac ? url.replace('127.0.0.1', 'host.docker.internal') : url);

interface Trend {
  readonly values: Readonly<Record<string, number>>;
}
type Summary = Readonly<Record<string, Trend | undefined>>;

async function k6(targets: readonly Target[]): Promise<Summary> {
  const config = {
    ...load,
    input,
    targets: targets.map(({ url, headers, run, tenant }) => ({
      url: reachable(url),
      base: reachable(url.slice(0, url.indexOf(tenant) + tenant.length)),
      headers,
      run,
    })),
  };
  // Through the standard input, so that no token appears in a command or a file.
  const script = await readFile('tests/load/api.k6.js', 'utf8');
  const child = spawn(
    'docker',
    [
      ...['run', '--rm', '--interactive', '--memory', '512m'],
      ...(isMac ? [] : ['--network', 'host']),
      ...[image, 'run', '--quiet', '--no-usage-report', '-'],
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
  child.stdin.end(`const config = ${JSON.stringify(config)};\n${script}`);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(code, 0, `k6 failed: ${errors.slice(-2_000)}`);
  return (JSON.parse(output) as { metrics: Summary }).metrics;
}

const print = (line: string): void => void process.stdout.write(`${line}\n`);
const computer = await describeComputer();
print(`${computer.processor}, ${computer.memoryGb} GB, commit ${computer.commit}`);
print(`${load.starts} starts/s and ${load.reads} reads/s for ${load.seconds} s\n`);

const startedAt = new Date();
const system = await System.start(load.workers, database, async ({ api }) => {
  await api.database.admin('CREATE EXTENSION pg_stat_statements');
});
try {
  const { engine } = system;
  const targets: Target[] = [];
  for (let index = 0; index < load.tenants; index += 1) {
    targets.push(await prepare(engine, await engine.tenant(), system.origin));
  }
  // Lists need something to show: about 50 runs per tenant.
  await send(targets, 100, Math.ceil(load.tenants / 2));
  await allFinished(engine);
  await engine.api.database.admin('ANALYZE');
  const before = await engine.api.database.admin('SELECT id FROM relay.workflow_runs');
  const old = new Set(before.rows.map(({ id }) => id));

  const swappedBefore = await swapped();
  const busy = watchProcessor();
  const metrics = await k6(targets);
  const busyDuring = busy();
  const swappedMb = Math.round(((await swapped()) - swappedBefore) / 2 ** 20);
  await delay(100);
  await allFinished(engine);
  system.assertHealthy();

  const after = await engine.api.database.admin('SELECT id FROM relay.workflow_runs');
  const runs = after.rows.map(({ id }) => String(id)).filter((id) => !old.has(id));
  await verify(engine, runs, nodes.length);
  const count = (name: string) => metrics[name]?.values['count'] ?? 0;
  const accepted = count('accepted');
  assert.ok(runs.length >= accepted, `${accepted - runs.length} accepted runs are missing`);
  assert.ok(runs.length <= accepted + count('unanswered'), 'there are runs nobody was told about');

  print('| Request | Requests/s | p50 | p95 | p99 | Highest, ms |');
  print('|---|---|---|---|---|---|');
  const rows = ['start', 'runs', 'run', 'tasks', 'events'].map((name) => {
    const times = metrics[`http_req_duration{name:${name}}`]?.values ?? {};
    const perSecond = count(`http_reqs{name:${name}}`) / load.seconds;
    const shown = ['med', 'p(95)', 'p(99)', 'max'].map((key) => (times[key] ?? NaN).toFixed(1));
    print(`| ${name} | ${perSecond.toFixed(1)} | ${shown.join(' | ')} |`);
    return { name, perSecond, times };
  });
  const totals = {
    accepted,
    stored: runs.length,
    unanswered: count('unanswered'),
    failedShare: metrics['http_req_failed']?.values['rate'],
    notSent: count('dropped_iterations'),
    busyDuring,
    swappedMb,
    onBattery: await onBattery(),
  };
  print(`\n${JSON.stringify(totals)}`);
  const folder = 'artifacts/benchmarks';
  await mkdir(folder, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[-:]|\.\d+/g, '');
  const file = `${folder}/${stamp}-${options.name}.json`;
  const report = { startedAt, computer, database, load, totals, rows, metrics };
  await writeFile(file, `${JSON.stringify(report, null, 2)}\n`);
  print(`Every accepted run finished correctly. Raw results: ${file}`);
} finally {
  await system.stop();
}
