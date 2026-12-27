import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { migrate } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { startDatabase, type TestDatabase } from '@relay/test-support';

const services = ['api', 'scheduler', 'worker'] as const;
type Service = (typeof services)[number];
let database: TestDatabase;

before(async () => {
  database = await startDatabase();
});
after(async () => {
  await database.stop();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

function start(service: Service, env: NodeJS.ProcessEnv) {
  const child: ChildProcess = spawn(process.execPath, [`apps/${service}/dist/main.js`], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, exited, output: () => output };
}

function environment(service: Service, port: number): NodeJS.ProcessEnv {
  const config = database.config(service);
  return {
    NODE_ENV: 'test',
    HTTP_PORT: String(port),
    DB_HOST: config.host,
    DB_PORT: String(config.port),
    DB_TLS: 'disable',
    DB_PASSWORD: config.password.reveal(),
    ...(service === 'api' && { PUBLIC_ORIGIN: `http://127.0.0.1:${port}` }),
  };
}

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
      const run = start(service, { DB_PASSWORD: 'canary-31ffe0' });
      assert.deepEqual(await run.exited, { code: 1, signal: null });
      assert.match(run.output(), /NODE_ENV is required/);
      assert.match(run.output(), /DB_HOST is required/);
      assert.ok(!run.output().includes('canary-31ffe0'));
    });
  });
}

// One test, because each step depends on the state left by the previous one.
it('readiness follows the database, and SIGTERM stops every process cleanly', async (t) => {
  const running = await Promise.all(
    services.map(async (service) => {
      const port = await freePort();
      const run = start(service, environment(service, port));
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

  await database.admin('ALTER ROLE relay_api NOLOGIN');
  await database.admin(
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'relay_api'",
  );
  const api = running.find(({ service }) => service === 'api');
  assert.ok(api);
  await waitForStatus(`${api.url}/ready`, 503);
  await waitForStatus(`${api.url}/live`, 200); // Still alive, and not restarted needlessly.
  await database.admin('ALTER ROLE relay_api LOGIN');
  await waitForStatus(`${api.url}/ready`, 200);

  for (const { service, run } of running) {
    run.child.kill('SIGTERM');
    assert.deepEqual(await run.exited, { code: 0, signal: null }, `${service}: ${run.output()}`);
    assert.match(run.output(), /shutdown finished/);
    assert.ok(!run.output().includes(database.config(service).password.reveal()));
  }
});
