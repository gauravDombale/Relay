import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { migrate } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { startDatabase, type TestDatabase } from '@relay/test-support';
import { environment, freePort, services, startProcess } from '../support/processes.ts';

let database: TestDatabase;

before(async () => {
  database = await startDatabase();
});
after(async () => {
  await database.stop();
});

/** Polls with a deadline. Returns undefined while the process is not listening yet. */
async function waitForStatus(url: string, expected: number): Promise<void> {
  const deadline = performance.now() + 10_000;
  let last: number | undefined;
  while (performance.now() < deadline) {
    last = await fetch(url).then(
      (response) => response.status,
      () => undefined,
    );
    if (last === expected) return;
    await delay(50);
  }
  assert.fail(`${url} answered ${last ?? 'nothing'}, expected ${expected}`);
}

for (const service of services) {
  describe(`the ${service} process`, () => {
    it('refuses to start without its settings, and names them', async () => {
      const run = startProcess(service, { DB_PASSWORD: 'canary-31ffe0' });
      assert.deepEqual(await run.exited, { code: 1, signal: null });
      assert.match(run.output(), /NODE_ENV is required/);
      assert.match(run.output(), /DB_HOST is required/);
      assert.ok(!run.output().includes('canary-31ffe0'));
    });
  });
}

// One test, because each step depends on the state left by the previous one.
it('readiness follows the database, and SIGTERM stops every process cleanly', async (t) => {
  const metricsPort = await freePort();
  const metricsOrigin = `http://127.0.0.1:${metricsPort}`;
  const running = await Promise.all(
    services.map(async (service) => {
      const port = await freePort();
      const run = startProcess(service, {
        ...environment(database, service, port),
        METRICS_PORT: String(metricsPort),
        RELAY_VERSION: 'a1b2c3d4e5f6',
      });
      t.after(() => run.child.kill('SIGKILL'));
      return { service, run, url: `http://127.0.0.1:${port}/health` };
    }),
  );
  const all = (path: string, status: number) =>
    Promise.all(running.map(({ url }) => waitForStatus(`${url}/${path}`, status)));

  await all('live', 200);
  await all('ready', 503); // The schema has not been migrated.
  await migrate(database.config('migrator'), createLogger({ service: 'test', level: 'error' }));
  await all('ready', 200);

  let offered = '';
  for (const { service, run, url } of running) {
    const own = url.replace('/health', '');
    if (service === 'api') {
      await fetch(`${own}/api/v1/tenants/3f0c1c1e-0000-4000-8000-000000000000/runs?limit=7`);
      assert.equal((await fetch(`${own}/metrics`)).status, 404); // Users can reach this port.
    }
    const text = await (await fetch(`${service === 'api' ? metricsOrigin : own}/metrics`)).text();
    offered += text;
    assert.match(text, /^relay_database_connections \d+$/m, service);
    assert.match(text, /^process_cpu_seconds_total/m, service);
    assert.match(text, /^relay_build_info\{version="a1b2c3d4e5f6"\} 1$/m, service);
    for (const line of run.output().trim().split('\n')) {
      assert.partialDeepStrictEqual(JSON.parse(line), { service, version: 'a1b2c3d4e5f6' });
    }
    assert.ok(!text.includes('3f0c1c1e'), 'metrics never contain an ID');
    const specific = {
      api: 'relay_api_request_seconds_count{method="GET",route="/api/v1/tenants/:tenantId/runs",status="401"} 1',
      scheduler: 'relay_scheduler_last_sweep_timestamp_seconds',
      worker: 'relay_worker_running_tasks 0',
    }[service];
    assert.ok(text.includes(specific), text);
  }
  // An alert or a chart with a wrong name would be silent, not broken.
  const design = await readFile('docs/low-level-design.md', 'utf8');
  const users = {
    'the alerts': await readFile('infra/monitoring/alerts.yaml', 'utf8'),
    'the dashboard': await readFile('infra/monitoring/grafana/dashboards/relay.json', 'utf8'),
    'the design': design.slice(design.indexOf('## 11. Metrics and alerts')),
  };
  for (const [user, text] of Object.entries(users)) {
    const used = text.match(/\b(relay_[a-z_]+|process_[a-z_]+|nodejs_[a-z_]+)\b/g);
    assert.ok(used && used.length > 10);
    for (const name of new Set(used)) {
      const family = name.replace(/_(bucket|count)$/, '');
      assert.match(offered, new RegExp(`^# TYPE (${name}|${family}) `, 'm'), `${user}: ${name}`);
    }
  }

  await database.admin('ALTER ROLE relay_api NOLOGIN');
  await database.admin(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'relay_api'",
  );
  const api = running.find(({ service }) => service === 'api');
  assert.ok(api);
  await waitForStatus(`${api.url}/ready`, 503);
  await waitForStatus(`${api.url}/live`, 200); // Still alive, and not restarted needlessly.
  const failing = await fetch(`${api.url.replace('/health', '')}/api/v1/me`, {
    headers: { cookie: `relay_session=${'a'.repeat(43)}` },
  });
  assert.equal(failing.status, 500); // A refused login is a wrong setting, not a busy database.
  // The health checks failed too, and do not count.
  assert.match(
    await (await fetch(`${metricsOrigin}/metrics`)).text(),
    /^relay_api_failures_total 1$/m,
  );
  await database.admin('ALTER ROLE relay_api LOGIN');
  await waitForStatus(`${api.url}/ready`, 200);

  for (const { service, run } of running) {
    run.child.kill('SIGTERM');
    assert.deepEqual(await run.exited, { code: 0, signal: null }, `${service}: ${run.output()}`);
    assert.match(run.output(), /shutdown finished/);
    assert.ok(!run.output().includes(database.config(service).password.reveal()));
  }
});

it('browsers are told to stay on HTTPS, but only where the console uses it', async (t) => {
  for (const [publicOrigin, expected] of [
    ['https://relay.test', 'max-age=31536000'],
    ['http://relay.test', null],
  ] as const) {
    const port = await freePort();
    const run = startProcess('api', {
      ...environment(database, 'api', port),
      PUBLIC_ORIGIN: publicOrigin,
    });
    t.after(() => run.child.kill('SIGKILL'));
    const url = `http://127.0.0.1:${port}/health/live`;
    await waitForStatus(url, 200);
    assert.equal((await fetch(url)).headers.get('strict-transport-security'), expected);
  }
});
