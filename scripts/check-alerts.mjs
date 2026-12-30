// Breaks the local stack in two ways and waits until the alert for it begins, and ends after the
// repair. Needs `npm run dev:up:monitoring`. Programs are only paused, so no data changes.
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const prometheus = `http://127.0.0.1:${process.env.RELAY_PROMETHEUS_PORT ?? 9090}`;
const drills = [
  { service: 'scheduler', alert: 'RelayServiceDown', job: 'relay-scheduler' },
  // The scheduler still answers, but cannot do its work.
  { service: 'postgres', alert: 'RelaySchedulerStuck' },
];
const compose = (...command) =>
  execFileSync('docker', ['compose', '-f', 'infra/compose.yaml', ...command], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });

async function ask(path) {
  const response = await fetch(`${prometheus}/api/v1/${path}`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Prometheus answered ${response.status}`);
  return (await response.json()).data;
}
const firing = async () =>
  (await ask('alerts')).alerts
    .filter(({ state }) => state === 'firing')
    .map(({ labels }) => ({ alert: labels.alertname, job: labels.job }));
const show = (alerts) => alerts.map(({ alert, job }) => (job ? `${alert} (${job})` : alert));

/** Returns the seconds that it took. */
async function until(what, seconds, check) {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > seconds * 1_000) {
      throw new Error(`not within ${seconds} s: ${what}. Firing: ${show(await firing()).join()}`);
    }
    await delay(1_000);
  }
  return Math.round((Date.now() - started) / 1_000);
}

let paused;
function repair() {
  if (paused === undefined) return;
  compose('unpause', paused);
  paused = undefined;
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    repair();
    process.exit(1);
  });
}

try {
  await ask('alerts').catch(() => {
    throw new Error(`Prometheus does not answer at ${prometheus}. Run: npm run dev:up:monitoring`);
  });
  await until('every program answers, and no alert is firing', 90, async () => {
    const { activeTargets } = await ask('targets?state=active');
    const jobs = new Set(
      activeTargets.filter(({ health }) => health === 'up').map(({ labels }) => labels.job),
    );
    return jobs.size === 3 && (await firing()).length === 0;
  });
  for (const { service, alert, job } of drills) {
    const active = async () =>
      (await firing()).some((one) => one.alert === alert && (!job || one.job === job));
    compose('pause', service);
    paused = service;
    const began = await until(`${alert} begins`, 150, active);
    const others = show(await firing()).join(', ');
    repair();
    const ended = await until('every alert ends', 150, async () => (await firing()).length === 0);
    console.log(
      `${service} paused: ${alert} after ${began} s, ended ${ended} s after the repair. ` +
        `Firing: ${others}`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  repair();
}
