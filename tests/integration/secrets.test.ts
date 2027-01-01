import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { it } from 'node:test';
import { migrate } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { startDatabase, startIdentityProvider } from '@relay/test-support';
import { field } from '../support/api.ts';
import { TestCollector } from '../support/collector.ts';
import { waitFor } from '../support/engine.ts';
import { environment, freePort, startProcess, type Service } from '../support/processes.ts';

const planted = (name: string) => `${name}-${randomBytes(12).toString('hex')}`;

/** The value as it is, and as it could look after passing through some library. */
const disguises = (value: string): string[] => [
  value,
  encodeURIComponent(value),
  JSON.stringify(value).slice(1, -1),
  Buffer.from(value).toString('hex'),
  // Base64 depends on the position. The middle is the same for one of three starts.
  ...[0, 1, 2].map((skip) => Buffer.from(value.slice(skip)).toString('base64').slice(0, -4)),
  ...[0, 1, 2].map((skip) => Buffer.from(value.slice(skip)).toString('base64url').slice(0, -4)),
];
const contains = (text: string, value: string) =>
  disguises(value).some((one) => text.includes(one));

// One test, because everything that happens is searched at the end.
it('secrets and contents stay where they belong, also when things go wrong', async (t) => {
  const database = await startDatabase();
  t.after(() => database.stop());
  const databaseLog: string[] = [];
  (await database.container.logs()).on('data', (chunk) => databaseLog.push(String(chunk)));
  const provider = await startIdentityProvider();
  t.after(() => provider.stop());
  const collector = await TestCollector.start();
  t.after(() => collector.stop());
  let migration = '';
  const destination = { write: (line: string) => void (migration += line) };
  await migrate(
    database.config('migrator'),
    createLogger({ service: 'migrate', level: 'debug', destination }),
  );

  const programs: ReturnType<typeof startProcess>[] = [];
  const metricsPort = await freePort();
  const launch = async (service: Service, more: NodeJS.ProcessEnv = {}, ready = 200) => {
    const port = await freePort();
    const program = startProcess(service, {
      ...environment(database, service, port),
      LOG_LEVEL: 'debug',
      TRACES_ENDPOINT: collector.url,
      ...(service === 'api' && {
        METRICS_PORT: String(metricsPort),
        OIDC_ISSUER: provider.issuer,
        OIDC_CLIENT_ID: provider.clientId,
        OIDC_CLIENT_SECRET: provider.clientSecret,
      }),
      ...(service === 'worker' && { WORKER_LEASE_MS: '1000', WORKER_HEARTBEAT_MS: '300' }),
      ...more,
    });
    programs.push(program);
    t.after(() => program.child.kill('SIGKILL'));
    const origin = `http://127.0.0.1:${port}`;
    await waitFor(`the ${service}`, async () => {
      assert.equal(program.child.exitCode, null, program.output());
      const answer = await fetch(`${origin}/health/ready`).catch(() => undefined);
      return answer?.status === ready || undefined;
    });
    return { ...program, origin };
  };
  const api = await launch('api');
  const worker = await launch('worker');
  await launch('scheduler');

  /** May be stored nowhere, not even in the database. */
  const credentials: Record<string, string> = {
    'client secret': provider.clientSecret,
    'made-up token': planted('bearer'),
    'made-up session': randomBytes(32).toString('base64url'),
    'in the address': planted('query'),
    'in the path': planted('path'),
    'in a broken body': planted('broken'),
    'in an unknown field': planted('unknown'),
    'in a header': planted('header'),
    'wrong password': planted('password'),
  };
  for (const role of ['migrator', 'api', 'scheduler', 'worker'] as const) {
    credentials[`password of ${role}`] = database.config(role).password.reveal();
  }
  /** Belongs in the database, and there only in these columns. */
  const contents = {
    input: planted('input'),
    config: planted('config'),
    reason: planted('reason'),
    person: planted('person'),
    refused: planted('refused'),
  };

  const send = async (
    path: string,
    { status, ...request }: RequestInit & { status: number },
  ): Promise<{ body: unknown; cookies: string[]; location: string }> => {
    const answer = await fetch(api.origin + path, { redirect: 'manual', ...request });
    const text = await answer.text();
    assert.equal(answer.status, status, `${path}: ${text}`);
    return {
      body: text.startsWith('{') ? (JSON.parse(text) as unknown) : undefined,
      cookies: answer.headers.getSetCookie().map((cookie) => cookie.split(';')[0] ?? ''),
      location: answer.headers.get('location') ?? '',
    };
  };
  let signIns = 0;
  const signIn = async (subject: string, changes: object, status: number) => {
    signIns += 1;
    const begun = await send('/auth/login', { status: 303 });
    const callback = provider.approve(new URL(begun.location), subject, changes);
    const attempt = begun.cookies[0] ?? '';
    for (const [index, part] of (attempt.split('=')[1] ?? '').split('.').entries()) {
      credentials[`sign-in ${signIns}, part ${index}`] = part;
    }
    credentials[`sign-in ${signIns}, code`] = callback.searchParams.get('code') ?? '';
    const finished = await send(callback.pathname + callback.search, {
      status,
      headers: { cookie: attempt },
    });
    return finished.cookies.find((cookie) => /^relay_session=./.test(cookie)) ?? '';
  };

  // What people normally do.
  const session = await signIn(contents.person, {}, 303);
  credentials['session'] = session.split('=')[1] ?? '';
  const me = await send('/api/v1/me', { status: 200, headers: { cookie: session } });
  credentials['csrf token'] = field(me.body, 'csrfToken');
  const headers = {
    cookie: session,
    'x-csrf-token': credentials['csrf token'],
    'content-type': 'application/json',
  };
  const post = async (path: string, status: number, body: object, more: object = {}) =>
    (
      await send(`/api/v1${path}`, {
        method: 'POST',
        status,
        headers: { ...headers, ...more },
        body: JSON.stringify(body),
      })
    ).body;
  const tenant = `/tenants/${field(await post('/tenants', 201, { name: 'Acme' }), 'id')}`;
  const token = await post(`${tenant}/api-tokens`, 201, { name: 'ci', scopes: ['run:read'] });
  credentials['api token'] = field(token, 'secret');
  const task = { handlerVersion: 1, retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100 } };
  const url = { url: { $ref: { from: 'run', path: ['value'] } } };
  const definition = {
    schemaVersion: 1,
    nodes: [
      { ...task, id: 'fetch', type: 'demo.fetch', input: url },
      { ...task, id: 'fails', type: 'demo.fetch', input: url, config: { failFirstAttempts: 5 } },
      { ...task, id: 'slow', type: 'demo.fetch', input: url, config: { durationMs: 4_000 } },
      {
        ...task,
        id: 'later',
        type: 'demo.fetch',
        input: { url: contents.config },
        dependsOn: ['slow'],
      },
    ],
  };
  const created = await post(`${tenant}/workflows`, 201, { name: 'Test', definition });
  const workflow = `${tenant}/workflows/${field(created, 'id')}`;
  await post(`${workflow}/publish`, 201, {}, { 'if-match': '"1"' });
  const key = { 'idempotency-key': randomUUID() };
  const input = { value: contents.input };
  const run = field(await post(`${workflow}/runs`, 202, { input }, key), 'id');

  // A worker is killed in the middle of a task, and another one has to repeat it.
  const slow = (attempt: number, outcome: string) =>
    waitFor(`attempt ${attempt} to be ${outcome}`, async () => {
      const found = await database.admin(
        `SELECT 1 FROM relay.task_attempts a JOIN relay.task_runs k ON k.id = a.task_id
         WHERE k.node_id = 'slow' AND a.attempt_no = $1 AND coalesce(a.outcome, 'RUNNING') = $2`,
        [attempt, outcome],
      );
      return found.rows.length > 0 || undefined;
    });
  await slow(1, 'RUNNING');
  // Claimed together with the slow one. Its output is searched for below, so it must be stored.
  await waitFor('the first task to be finished', async () => {
    const found = await database.admin(
      `SELECT 1 FROM relay.task_runs WHERE node_id = 'fetch' AND state = 'SUCCEEDED'`,
    );
    return found.rows.length > 0 || undefined;
  });
  worker.child.kill('SIGKILL');
  await launch('worker');
  await slow(1, 'LEASE_EXPIRED');
  await slow(2, 'RUNNING');

  // What people do wrong, or on purpose.
  const secrets = credentials as Record<string, string> & { 'made-up token': string };
  await signIn('mallory', { wrongKey: true }, 401);
  await send(`/auth/callback?code=${secrets['in the address']}&state=x`, { status: 401 });
  await send(`/api/v1/me?access_token=${secrets['in the address']}`, { status: 401 });
  await send(`/api/v1/${secrets['in the path']}`, { status: 404 });
  const asked = (more: Record<string, string>) => ({ status: 401, headers: more });
  await send('/api/v1/me', asked({ authorization: `Bearer ${secrets['made-up token']}` }));
  await send('/api/v1/me', asked({ cookie: `relay_session=${secrets['made-up session']}` }));
  await send('/api/v1/me', asked({ 'x-api-key': secrets['in a header'] ?? '' }));
  await send('/api/v1/tenants', {
    method: 'POST',
    status: 400,
    headers,
    body: `{"password": "${secrets['in a broken body']}"`,
  });
  await post('/tenants', 400, { name: 'x', password: secrets['in an unknown field'] });
  await post(`${workflow}/runs`, 409, { input: { value: contents.refused } }, key);
  await send(`/api/v1${tenant}/runs?status=${secrets['in the address']}`, { status: 400, headers });
  await post(`${tenant}/runs/${run}/cancel`, 200, { reason: contents.reason });

  // The database refuses a row, which PostgreSQL would describe with everything in it.
  await database.admin(
    `ALTER TABLE relay.workflow_runs ADD CONSTRAINT broken CHECK (length(input::text) < 5) NOT VALID`,
  );
  const again = { 'idempotency-key': randomUUID() };
  await post(`${workflow}/runs`, 500, { input: { value: contents.refused } }, again);
  await database.admin('ALTER TABLE relay.workflow_runs DROP CONSTRAINT broken');
  await launch('worker', { DB_PASSWORD: secrets['wrong password'] ?? '' }, 503);
  await database.admin(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename LIKE 'relay_%'`,
  );
  await waitFor('the run to end', async () => {
    const found = await database.admin('SELECT status FROM relay.workflow_runs WHERE id = $1', [
      run,
    ]);
    return found.rows[0]?.['status'] === 'CANCELLED' || undefined;
  });
  for (const [index, value] of provider.issued.entries()) credentials[`provider ${index}`] = value;

  const metrics = await (await fetch(`http://127.0.0.1:${metricsPort}/metrics`)).text();
  for (const { child, exited } of programs) {
    child.kill('SIGTERM'); // Sends the last spans.
    await exited;
  }

  // Each place must hold what belongs there. Otherwise nothing was searched.
  const places = {
    'the logs': [programs.map(({ output }) => output()).join(''), run],
    'the log of the migration': [migration, '0001_'],
    'the log of PostgreSQL': [databaseLog.join(''), 'violates check constraint "broken"'],
    'the metrics': [metrics, 'relay_api_failures_total 1'],
    'the traces': [collector.raw, run],
  } as const;
  const everywhere = { ...credentials, ...contents };
  assert.ok(Object.keys(everywhere).length > 25);
  for (const [name, value] of Object.entries(everywhere)) {
    assert.ok(value.length >= 16, `${name} is too short to be searched for`);
  }
  const leaks: string[] = [];
  for (const [place, [text, expected]] of Object.entries(places)) {
    assert.ok(text.includes(expected), `${place} should contain ${expected}`);
    for (const [name, value] of Object.entries(everywhere)) {
      if (contains(text, value)) leaks.push(`${name} in ${place}`);
    }
  }

  const tables = await database.admin(
    `SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
     WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
  );
  const columns: Record<string, Set<string>> = {};
  for (const { name: table } of tables.rows) {
    const rows = await database.admin(`SELECT to_jsonb(t) AS row FROM ${String(table)} t`);
    for (const { row } of rows.rows) {
      for (const [column, value] of Object.entries(row as object)) {
        const text = JSON.stringify(value);
        for (const [name, wanted] of Object.entries(everywhere)) {
          if (contains(text, wanted))
            (columns[name] ??= new Set()).add(`${String(table)}.${column}`);
        }
      }
    }
  }
  assert.deepEqual(leaks, []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(columns).map(([name, found]) => [name, [...found].sort()])),
    {
      input: ['relay.task_runs.output', 'relay.workflow_runs.input'],
      config: ['relay.workflow_drafts.definition', 'relay.workflow_versions.definition'],
      reason: ['relay.workflow_runs.cancel_reason'],
      person: ['relay.users.display_name', 'relay.users.email', 'relay.users.subject'],
    },
  );
});
