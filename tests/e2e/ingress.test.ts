import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { connect } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { startDatabase, type TestDatabase } from '@relay/test-support';
import { migrate } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { waitFor } from '../support/engine.ts';
import {
  environment,
  freePort,
  startConsole,
  startProcess,
  type RunningProcess,
} from '../support/processes.ts';

// What reaches the API through the built console. No browser: a browser cannot misbehave like this.
describe('misuse through the console', { concurrency: true }, () => {
  let database: TestDatabase;
  const running: RunningProcess[] = [];
  const signIns = 5;

  before(async () => {
    database = await startDatabase();
    const quiet = createLogger({ service: 'test', level: 'error' });
    await migrate(database.config('migrator'), quiet);
  });
  after(async () => {
    for (const { child } of running) child.kill('SIGKILL');
    await Promise.all(running.map(({ exited }) => exited));
    await database.stop();
  });

  /** Its own API and console, so that one test does not use up the limit of another. */
  async function start(consoleSettings: NodeJS.ProcessEnv = {}) {
    const [apiPort, webPort] = [await freePort(), await freePort()];
    const origin = `http://127.0.0.1:${webPort}`;
    const api = startProcess('api', {
      ...environment(database, 'api', apiPort),
      PUBLIC_ORIGIN: origin,
      DEV_LOGIN: 'enabled',
      TRUSTED_PROXIES: '127.0.0.1',
      SIGN_INS_PER_MINUTE: String(signIns),
    });
    running.push(api, startConsole(webPort, `http://127.0.0.1:${apiPort}`, consoleSettings));
    await waitFor('the console and the API', async () => {
      const url = `${origin}/api/v1/me`;
      const answer = await fetch(url).catch(() => undefined);
      return answer?.status === 401 || undefined;
    });
    return { origin, webPort, api };
  }

  const signIn = (origin: string, headers: Record<string, string>) =>
    fetch(`${origin}/auth/dev-login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ name: 'visitor' }),
    });

  it('counts the real address, whatever the visitor claims', async () => {
    const { origin, api } = await start();
    const statuses: number[] = [];
    for (let index = 0; index < signIns + 1; index += 1) {
      const claim = `203.0.113.${index}`;
      const answer = await signIn(origin, { 'x-forwarded-for': claim, forwarded: `for=${claim}` });
      statuses.push(answer.status);
    }
    assert.deepEqual(statuses, [...Array<number>(signIns).fill(204), 429]);
    assert.match(api.output(), /"address":"127\.0\.0\.1"/);
    assert.ok(!api.output().includes('203.0.113.'));

    const page = await fetch(`${origin}/auth/login`, { headers: { accept: 'text/html' } });
    assert.equal(page.status, 200);
    assert.match(page.url, /\/sign-in\?problem=TOO_MANY_REQUESTS$/);
    assert.match(await page.text(), /Too many attempts to sign in/);
  });

  it('counts what a named proxy reports, and nothing that stands before it', async () => {
    const { origin, api } = await start({ TRUSTED_PROXIES: '127.0.0.1' });
    const from = (address: string, claim: number) =>
      signIn(origin, { 'x-forwarded-for': `203.0.113.${claim}, ${address}` });
    const statuses: number[] = [];
    for (let index = 0; index < signIns + 1; index += 1) {
      statuses.push((await from('198.51.100.7', index)).status);
    }
    assert.deepEqual(statuses, [...Array<number>(signIns).fill(204), 429]);
    assert.equal((await from('198.51.100.8', 0)).status, 204, 'another visitor is not affected');
    assert.match(api.output(), /"address":"198\.51\.100\.7"/);
    assert.ok(!api.output().includes('203.0.113.'));
  });

  it('refuses a body that is too large, with and without an announced length', async () => {
    const { origin, api } = await start();
    const body = JSON.stringify({ name: randomBytes(1_500_000).toString('hex') });
    for (const length of [{ 'content-length': body.length }, {}]) {
      const { status, text } = await new Promise<{ status?: number; text: string }>(
        (resolve, reject) => {
          const headers = { 'content-type': 'application/json', ...length };
          const outgoing = request(`${origin}/auth/dev-login`, { method: 'POST', headers });
          outgoing.on('error', reject);
          outgoing.on('response', (answer) => {
            let text = '';
            answer.on('data', (chunk: Buffer) => (text += chunk.toString()));
            answer.on('end', () => {
              resolve({ ...(answer.statusCode && { status: answer.statusCode }), text });
            });
          });
          for (let from = 0; from < body.length; from += 65_536) {
            outgoing.write(body.slice(from, from + 65_536));
          }
          outgoing.end();
        },
      );
      assert.equal(status, 413);
      assert.match(text, /PAYLOAD_TOO_LARGE/);
    }
    // The console refuses an announced one itself. The API would close the connection on it.
    assert.equal(api.output().split('"code":"PAYLOAD_TOO_LARGE"').length - 1, 1);
    // The console still works afterwards.
    assert.equal((await signIn(origin, {})).status, 204);
  });

  it('gives the reason of a refusal, also when the request is large', async () => {
    const { origin } = await start();
    const body = JSON.stringify({ name: randomBytes(550_000).toString('hex') });
    // The API knows its answer before the body has arrived.
    const statuses = new Map<number, number>();
    for (let index = 0; index < 100; index += 1) {
      const { status } = await fetch(`${origin}/api/v1/tenants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(index % 2 === 0 ? { body } : { body: new Blob([body]).stream(), duplex: 'half' }),
      });
      statuses.set(status, (statuses.get(status) ?? 0) + 1);
    }
    assert.deepEqual([...statuses], [[401, 100]]);
  });

  it('cuts off a request that never finishes', async () => {
    const { webPort } = await start();
    const started = performance.now();
    const socket = connect(webPort, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.resume();
    socket.write(
      'POST /auth/dev-login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{',
    );
    await new Promise((resolve) => socket.once('close', resolve));
    // Node looks for such requests every 30 s, and the limit is 10 s. The default is 5 minutes.
    assert.ok(performance.now() - started < 60_000);
  });
});
