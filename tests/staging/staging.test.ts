import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { address, fetchStaging, folder, port } from '../../scripts/staging-client.mjs';

// Looks at the running staging stack from outside. Start it with `npm run staging:up`.

const project = 'relay-staging';
const own = ['proxy', 'web', 'api', 'scheduler', 'worker'];
const execute = promisify(execFile);
/** Never throws, because many tests are about something that must not work. */
const docker = async (...args: string[]) => {
  try {
    const { stdout, stderr } = await execute('docker', args, { maxBuffer: 1e8, timeout: 60_000 });
    return { code: 0, text: stdout + stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, text: failed.stdout + failed.stderr };
  }
};

type Ports = Record<string, { HostIp: string; HostPort: string }[] | null>;
interface Container {
  readonly Id: string;
  readonly Image: string;
  readonly Config: { Image: string; User: string; Env: string[]; Labels: Record<string, string> };
  readonly HostConfig: {
    ReadonlyRootfs: boolean;
    CapDrop: string[];
    SecurityOpt: string[];
    PortBindings: Ports;
  };
  readonly NetworkSettings: { Ports: Ports; Networks: Record<string, { IPAddress: string }> };
}
let containers: (Container & { service: string })[];
const one = (service: string) =>
  containers.find((container) => container.service === service) ?? assert.fail(service);
/** Runs a few lines in the Node program of a container. */
const inside = (service: string, script: string) =>
  docker('exec', one(service).Id, '/usr/local/bin/node', '-e', script);
const sql = async (statement: string) => {
  const psql = ['psql', '-U', 'postgres', '-d', 'relay', '-Atc', statement];
  const { code, text } = await docker('exec', one('postgres').Id, ...psql);
  assert.equal(code, 0, text);
  return text.trim();
};
const logs = async (since = '0') => {
  const all = await Promise.all(containers.map(({ Id }) => docker('logs', '--since', since, Id)));
  return all.map(({ text }) => text).join('\n');
};

before(async () => {
  const filter = `label=com.docker.compose.project=${project}`;
  const { text } = await docker('ps', '--quiet', '--filter', filter);
  const ids = text.trim().split('\n').filter(Boolean);
  assert.ok(ids.length > 0, 'Staging does not run. Start it with: npm run staging:up');
  const found = JSON.parse((await docker('inspect', ...ids)).text) as Container[];
  containers = found.map((container) => ({
    ...container,
    service: container.Config.Labels['com.docker.compose.service'] ?? '',
  }));
  for (const service of [...own, 'postgres', 'keycloak']) one(service);
});

/** A visitor with cookies for each host, as in a browser. */
class Visitor {
  readonly #jars = new Map<string, Map<string, string>>();
  csrfToken = '';

  async send(method: string, target: string, body?: unknown, more: Record<string, string> = {}) {
    const url = new URL(target, address.relay);
    const jar = this.#jars.get(url.host) ?? new Map<string, string>();
    this.#jars.set(url.host, jar);
    const form = body instanceof URLSearchParams;
    const answer = await fetchStaging(url.href, {
      method,
      headers: {
        cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(this.csrfToken !== '' && { 'x-csrf-token': this.csrfToken }),
        ...(body !== undefined && {
          'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json',
        }),
        ...more,
      },
      ...(body !== undefined && { body: form ? body.toString() : JSON.stringify(body) }),
    });
    for (const cookie of answer.headers['set-cookie'] ?? []) {
      const [, name = '', value = ''] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
      if (value === '') jar.delete(name);
      else jar.set(name, value);
    }
    return answer;
  }

  async json(method: string, path: string, body?: unknown, more?: Record<string, string>) {
    const answer = await this.send(method, `/api/v1${path}`, body, more);
    assert.ok(answer.status < 300, `${method} ${path}: ${answer.status} ${answer.text}`);
    return (answer.text === '' ? {} : JSON.parse(answer.text)) as Record<string, unknown>;
  }

  /** Signs in at the provider, and returns the cookie that Relay set. */
  async signIn(): Promise<string> {
    let begin = await this.send('GET', '/auth/login');
    if (begin.status === 429) {
      // An earlier run of these tests used up the limit of this minute.
      await delay(Number(begin.headers['retry-after']) * 1_000 + 500);
      begin = await this.send('GET', '/auth/login');
    }
    assert.equal(begin.status, 303, begin.text);
    const page = await this.send('GET', begin.headers.location ?? '');
    const action = /action="([^"]+)"/.exec(page.text)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(action, `the provider showed no form: ${page.status} ${page.text.slice(0, 300)}`);
    assert.equal(new URL(action).origin, address.provider.origin);
    const password = await readFile(`${folder}/.secrets/keycloak_demo_password`, 'utf8');
    const form = new URLSearchParams({ username: 'demo', password });
    const accepted = await this.send('POST', action, form);
    assert.equal(accepted.status, 302, accepted.text.slice(0, 300));
    const callback = await this.send('GET', accepted.headers.location ?? '');
    assert.equal(callback.status, 303, callback.text);
    this.csrfToken = String((await this.json('GET', '/me'))['csrfToken']);
    return (callback.headers['set-cookie'] ?? []).join('\n');
  }
}

describe('from outside', () => {
  it('only the HTTPS address can be reached, and only on this computer', () => {
    // What was asked for, too: Docker ignores a port of a container without a way out.
    const published = containers.flatMap(({ service, HostConfig, NetworkSettings }) =>
      [HostConfig.PortBindings, NetworkSettings.Ports].flatMap((ports) =>
        Object.values(ports)
          .flatMap((bindings) => bindings ?? [])
          .map(({ HostIp, HostPort }) => `${service} ${HostIp}:${HostPort}`),
      ),
    );
    assert.deepEqual([...new Set(published)], [`proxy 127.0.0.1:${port}`]);
  });

  it('nothing answers without encryption, or in an old way', async () => {
    const plain = await new Promise<number | undefined>((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port, path: '/sign-in' }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      outgoing.on('error', reject).end();
    });
    assert.equal(plain, 400);
    const { hostname: servername } = address.relay;
    const agree = (maxVersion: 'TLSv1.1' | 'TLSv1.3') =>
      new Promise<string>((resolve) => {
        const options = { host: '127.0.0.1', port, servername, minVersion: 'TLSv1' as const };
        const socket = connect({ ...options, maxVersion, rejectUnauthorized: false }, () => {
          resolve(socket.getProtocol() ?? '');
          socket.destroy();
        });
        socket.on('error', () => {
          resolve('refused');
        });
      });
    assert.equal(await agree('TLSv1.3'), 'TLSv1.3');
    assert.equal(await agree('TLSv1.1'), 'refused');
  });

  it('there is no development login, and no metrics', async () => {
    const visitor = new Visitor();
    assert.equal((await visitor.send('POST', '/auth/dev-login', { name: 'x' })).status, 404);
    const page = await visitor.send('GET', '/sign-in');
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /development/i);
    for (const path of ['/metrics', '/api/metrics']) {
      assert.equal((await visitor.send('GET', path)).status, 404, path);
    }
  });

  it('a person signs in, runs a workflow, follows it live, and signs out', async () => {
    const person = new Visitor();
    const cookie = await person.signIn();
    assert.match(cookie, /__Host-\S+=\S+;.*HttpOnly.*Secure/);
    const page = await person.send('GET', '/sign-in');
    assert.match(String(page.headers['content-security-policy']), /'nonce-/);
    const me = await person.send('GET', '/api/v1/me');
    assert.match(String(me.headers['strict-transport-security']), /max-age=\d{8}/);
    assert.equal(me.headers['server'], undefined);

    const tenant = String((await person.json('POST', '/tenants', { name: 'Smoke test' }))['id']);
    const base = `/tenants/${tenant}`;
    const definition = {
      schemaVersion: 1,
      nodes: [
        { id: 'fetch', type: 'demo.fetch', handlerVersion: 1, config: { durationMs: 200 } },
        { id: 'notify', type: 'demo.notify', handlerVersion: 1, dependsOn: ['fetch'] },
      ],
    };
    const made = await person.json('POST', `${base}/workflows`, { name: 'Smoke', definition });
    const workflow = `${base}/workflows/${String(made['id'])}`;
    await person.json('POST', `${workflow}/publish`, undefined, { 'if-match': '"1"' });
    const key = { 'idempotency-key': randomUUID() };
    const run = await person.json('POST', `${workflow}/runs`, { input: {} }, key);
    const again = await person.json('POST', `${workflow}/runs`, { input: {} }, key);
    assert.equal(again['id'], run['id']);

    // Event by event, through both proxies, until Relay says that the run has ended.
    const stream = await person.send(
      'GET',
      `/api/v1${base}/runs/${String(run['id'])}/events/stream`,
    );
    assert.equal(stream.status, 200);
    assert.match(stream.text, /event: end/);
    const finished = await person.json('GET', `${base}/runs/${String(run['id'])}`);
    assert.equal(finished['status'], 'SUCCEEDED');

    assert.equal((await person.send('POST', '/auth/logout')).status, 204);
    assert.equal((await person.send('GET', '/api/v1/me')).status, 401);
  });
});

describe('inside', () => {
  it('exactly the images of the release run, without rights they do not need', async () => {
    const release = JSON.parse(await readFile(`${folder}/.state/release.json`, 'utf8')) as {
      version: string;
      images: Record<string, { id: string }>;
    };
    for (const { service, Image, Config, HostConfig } of containers) {
      if (!own.includes(service)) continue;
      assert.equal(Image, release.images[service]?.id, service);
      assert.equal(Config.User, 'nonroot', service);
      assert.equal(HostConfig.ReadonlyRootfs, true, service);
      assert.deepEqual(HostConfig.CapDrop, ['ALL'], service);
      assert.ok(HostConfig.SecurityOpt.includes('no-new-privileges:true'), service);
      assert.ok(Config.Env.includes(`RELAY_VERSION=${release.version}`), service);
    }
    for (const service of ['api', 'scheduler', 'worker']) {
      assert.ok(one(service).Config.Env.includes('NODE_ENV=production'), service);
    }
  });

  it('no program of Relay can reach the internet, or more than it needs', async () => {
    const reach = async (service: string, host: string, to: number) => {
      const script = `require('node:net').connect({ host: '${host}', port: ${to}, timeout: 2500 })
        .on('connect', () => { console.log('open'); process.exit(); })
        .on('timeout', () => { console.log('closed'); process.exit(); })
        .on('error', () => { console.log('closed'); process.exit(); })`;
      return (await inside(service, script)).text.trim();
    };
    const programs = ['api', 'web', 'scheduler', 'worker'];
    const outside = programs.flatMap((service) => [
      reach(service, '1.1.1.1', 443),
      reach(service, 'example.com', 443),
    ]);
    assert.deepEqual(new Set(await Promise.all(outside)), new Set(['closed']));
    // The same question finds what is there, so "closed" means something.
    assert.equal(await reach('api', 'postgres', 5432), 'open');
    assert.equal(await reach('api', address.provider.hostname, port), 'open');
    assert.equal(await reach('web', 'api', 3000), 'open');
    assert.equal(await reach('web', 'postgres', 5432), 'closed');
    for (const service of programs) {
      assert.equal(await reach(service, 'keycloak', 8080), 'closed', service);
    }
  });

  it('the database speaks only through encrypted connections', async () => {
    const connections = await sql(
      `SELECT DISTINCT s.ssl, s.version FROM pg_stat_ssl s JOIN pg_stat_activity a USING (pid)
       WHERE a.usename LIKE 'relay%'`,
    );
    assert.equal(connections, 't|TLSv1.3');
    const password = await readFile(`${folder}/.secrets/relay_api_password`, 'utf8');
    const ask = (mode: string) =>
      docker(
        ...[
          'exec',
          '--env',
          `PGPASSWORD=${password}`,
          one('postgres').Id,
          'psql',
          '-Atc',
          'SELECT 1',
        ],
        `host=postgres user=relay_api dbname=relay sslmode=${mode}`,
      );
    assert.equal((await ask('require')).text.trim(), '1');
    const plain = await ask('disable');
    assert.notEqual(plain.code, 0);
    assert.match(plain.text, /no encryption/);
  });

  it('every program may read the certificates, whoever it runs as', async () => {
    // Docker on a Mac ignores these rights, Docker on Linux does not.
    for (const name of ['database.crt', 'proxy.crt']) {
      const { mode } = await stat(`${folder}/.state/${name}`);
      assert.equal((mode & 0o777).toString(8), '644', name);
    }
  });

  it('a program does not talk to a database with another certificate', async () => {
    const { Image } = one('worker');
    const mount = (from: string, to: string) => ['--volume', `${folder}/${from}:${to}:ro`];
    const start = (certificate: string) =>
      docker(
        ...['run', '--rm', '--read-only', '--network', `${project}_database`],
        ...['--env', 'NODE_ENV=production', '--env', 'DB_HOST=postgres'],
        ...['--env', 'DB_PASSWORD_FILE=/password', '--env', 'DB_TLS_CA_FILE=/authority'],
        ...mount('.secrets/relay_worker_password', '/password'),
        ...mount(`.state/${certificate}.crt`, '/authority'),
        ...['--entrypoint', '/usr/local/bin/node', Image, '--input-type=module', '--eval'],
        `import { loadWorkerConfig } from '@relay/config';
         import { createPool } from '@relay/persistence';
         import { createLogger } from '@relay/telemetry';
         const logger = createLogger({ service: 'test', level: 'error' });
         const pool = createPool(loadWorkerConfig(process.env).database, 'test', logger);
         await pool.query('SELECT 1').then(() => console.log('connected'),
           (error) => console.log('refused', error.code ?? error.message));
         await pool.end();`,
      );
    assert.match((await start('database')).text, /connected/);
    assert.match((await start('proxy')).text, /refused .*(CERT|SIGNATURE|certificate)/);
  });
});

describe('when something goes wrong', () => {
  it('a visitor who invents addresses is still counted as one', async () => {
    // Older lines could hide a mistake.
    const since = String(Math.floor(Date.now() / 1_000));
    const answers: number[] = [];
    for (let index = 0; index < 62 && answers.at(-1) !== 429; index += 1) {
      const claim = `203.0.113.${index}`;
      const headers = { 'x-forwarded-for': claim, forwarded: `for=${claim}`, 'x-real-ip': claim };
      answers.push((await fetchStaging('/auth/login', { headers })).status);
    }
    assert.equal(answers.at(-1), 429);
    // Docker passes a line on a moment after the program wrote it.
    let text = await logs(since);
    for (let tries = 0; tries < 50 && !text.includes('"address":'); tries += 1) {
      await delay(100);
      text = await logs(since);
    }
    const counted = [...text.matchAll(/"address":"([^"]*)"/g)].map(([, value]) => value);
    assert.equal(counted.length, 1, `counted: ${counted.join()}`);
    const programs = containers.flatMap(({ NetworkSettings }) =>
      Object.values(NetworkSettings.Networks).map(({ IPAddress }) => IPAddress),
    );
    assert.ok(!programs.includes(counted[0] ?? ''), `${String(counted[0])} is one of the programs`);
    assert.doesNotMatch(text, /203\.0\.113\./);
  });

  it('a console that is away gives an error, and its log keeps the secrets of a request', async () => {
    const web = one('web').Id;
    assert.equal((await docker('stop', web)).code, 0);
    try {
      const answer = await fetchStaging('/auth/callback?code=planted-code-7341', {
        headers: { cookie: 'planted=planted-cookie-7341', authorization: 'planted-token-7341' },
      });
      assert.equal(answer.status, 502);
    } finally {
      await docker('start', web);
    }
    const proxy = (await docker('logs', one('proxy').Id)).text;
    assert.match(proxy, /"status":502/);
    assert.doesNotMatch(proxy, /planted/);
    const back = await fetchStaging('/health/live');
    assert.equal(back.status, 200, 'the proxy waits until the console is back');
  });

  it('the proxy waits for a program that is starting, but never repeats a change', async (t) => {
    const name = `relay-proxy-test-${randomUUID()}`;
    t.after(async () => {
      await docker('rm', '--force', `${name}-proxy`, `${name}-program`);
      await docker('network', 'rm', name);
    });
    assert.equal((await docker('network', 'create', '--internal', name)).code, 0);
    // A program that takes 3 s to start, and then breaks off after it received a request.
    const program = `const received = { GET: 0, POST: 0 };
      setTimeout(() => require('node:http').createServer((request, response) => {
        if (request.url === '/health/live') return response.end('ok');
        received[request.method] += 1;
        if (request.url === '/break') return request.socket.destroy();
        response.end(JSON.stringify(received));
      }).listen(3000), 3000);`;
    const node = ['--entrypoint', '/usr/local/bin/node', one('api').Image, '--eval'];
    const started = await Promise.all([
      docker('run', '--detach', '--name', `${name}-program`, '--network', name, ...node, program),
      docker(
        ...['run', '--detach', '--name', `${name}-proxy`, '--network', name],
        ...['--network-alias', 'relay.localhost', '--env', `CONSOLE=${name}-program:3000`],
        ...['--env', 'RELAY_ORIGIN=https://relay.localhost:8443'],
        ...['--env', 'PROVIDER_ORIGIN=https://id.relay.localhost:8443', one('proxy').Image],
      ),
    ]);
    for (const { code, text } of started) assert.equal(code, 0, text);
    const ask = `const ask = (method, path) => new Promise((resolve) => require('node:https')
        .request({ host: 'relay.localhost', port: 8443, method, path, rejectUnauthorized: false },
          (answer) => { let text = ''; answer.on('data', (part) => (text += part));
            answer.on('end', () => resolve(answer.statusCode + ' ' + text)); })
        .on('error', (error) => resolve(error.code)).end());
      (async () => {
        let first = await ask('GET', '/first');
        // No connection, or no certificate yet: the proxy itself is still starting.
        for (let left = 40; /^E/.test(first) && left > 0; left -= 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          first = await ask('GET', '/first');
        }
        const rest = [];
        for (const method of ['GET', 'POST', 'POST']) rest.push(await ask(method, '/break'));
        console.log([first, ...rest, await ask('GET', '/last')].map((text) => text.trim()).join());
      })();`;
    const { text } = await docker('exec', `${name}-program`, '/usr/local/bin/node', '-e', ask);
    // The GET may have been repeated once, on a new connection. That changes nothing.
    assert.match(
      text.trim(),
      /^200 {"GET":1,"POST":0},502 ?,502 ?,502 ?,200 {"GET":[34],"POST":2}$/,
    );
  });

  it('no password of the stack is in its logs', async () => {
    const text = await logs();
    assert.match(text, /service started/);
    const files = await readdir(`${folder}/.secrets`);
    assert.ok(files.length >= 8);
    for (const file of files) {
      const secret = await readFile(`${folder}/.secrets/${file}`, 'utf8');
      assert.ok(secret.length > 40 && !text.includes(secret), file);
    }
  });
});
