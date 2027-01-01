import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, describe, it } from 'node:test';
import { field, type Answer, type Headers, type Method, type Person } from '../support/api.ts';
import { TestEngine, type TestTenant } from '../support/engine.ts';

// Every route of the API that belongs to a workspace, with the least role that may use it and the
// scope that a token needs. Null means that no token may. A route that is not listed fails below.
type Row = readonly [
  route: string,
  role: 'viewer' | 'editor' | 'admin' | 'owner',
  scope: string | null,
  body?: object | undefined,
];
const definition = {
  schemaVersion: 1,
  nodes: [
    {
      id: 'a',
      type: 'demo.extract',
      handlerVersion: 1,
      config: { durationMs: 1 },
      input: { body: 'x' },
    },
  ],
};
const schedule = {
  name: 'New',
  workflowId: '{workflowId}',
  cron: '0 0 1 1 *',
  timeZone: 'UTC',
  input: { value: 'x' },
};
const table: readonly Row[] = [
  ['GET /members', 'owner', null],
  ['PUT /members/{userId}', 'owner', null, { role: 'viewer' }],
  ['DELETE /members/{userId}', 'owner', null],
  ['GET /api-tokens', 'owner', null],
  ['POST /api-tokens', 'owner', null, { name: 'x', scopes: ['run:read'] }],
  ['DELETE /api-tokens/{tokenId}', 'owner', null],
  ['GET /workflows', 'viewer', 'workflow:read'],
  ['POST /workflows', 'editor', 'workflow:write', { name: 'x', definition }],
  ['GET /workflows/{workflowId}', 'viewer', 'workflow:read'],
  ['GET /workflows/{workflowId}/draft', 'viewer', 'workflow:read'],
  ['PATCH /workflows/{workflowId}/draft', 'editor', 'workflow:write', { definition }],
  ['POST /workflows/{workflowId}/validate', 'editor', 'workflow:write'],
  ['POST /workflows/{workflowId}/publish', 'editor', 'workflow:write'],
  ['GET /workflows/{workflowId}/versions', 'viewer', 'workflow:read'],
  ['GET /workflows/{workflowId}/versions/{version}', 'viewer', 'workflow:read'],
  ['GET /task-types', 'viewer', 'workflow:read'],
  ['GET /audit-events', 'admin', null],
  ['POST /workflows/{workflowId}/runs', 'editor', 'run:write', { input: { value: 'x' } }],
  ['POST /runs/{runId}/rerun', 'editor', 'run:write', { mode: 'FULL' }],
  ['POST /runs/{runId}/cancel', 'editor', 'run:write', { reason: 'x' }],
  ['POST /runs/{runId}/pause', 'editor', 'run:write'],
  ['POST /runs/{runId}/resume', 'editor', 'run:write'],
  ['GET /runs/{runId}', 'viewer', 'run:read'],
  ['GET /runs', 'viewer', 'run:read'],
  ['GET /runs/{runId}/tasks', 'viewer', 'run:read'],
  ['GET /runs/{runId}/events', 'viewer', 'run:read'],
  ['GET /runs/{runId}/events/stream', 'viewer', 'run:read'],
  ['GET /failed-tasks', 'viewer', 'run:read'],
  ['GET /tasks/{taskId}', 'viewer', 'run:read'],
  ['GET /tasks/{taskId}/attempts', 'viewer', 'run:read'],
  ['GET /limits', 'viewer', 'run:read'],
  ['PUT /limits/task-types/{type}', 'owner', null, { maxActive: 5 }],
  ['DELETE /limits/task-types/{type}', 'owner', null],
  ['GET /workers', 'viewer', 'run:read'],
  ['GET /schedules', 'viewer', 'run:read'],
  ['POST /schedules', 'admin', null, schedule],
  ['GET /schedules/{scheduleId}', 'viewer', 'run:read'],
  ['PUT /schedules/{scheduleId}', 'admin', null, schedule],
  ['DELETE /schedules/{scheduleId}', 'admin', null],
  ['POST /schedules/{scheduleId}/enable', 'admin', null],
  ['POST /schedules/{scheduleId}/disable', 'admin', null],
  ['GET /schedules/{scheduleId}/firings', 'viewer', 'run:read'],
];
const roles = ['viewer', 'editor', 'admin', 'owner'] as const;
const scopes = ['workflow:read', 'workflow:write', 'run:read', 'run:write'] as const;

let engine: TestEngine;
let tenant: TestTenant;
let people: Record<(typeof roles)[number], Person>;
/** Things that exist in the workspace, and things that exist nowhere. */
let real: Record<string, string>;
const madeUp = (): Record<string, string> => ({
  ...Object.fromEntries(
    ['userId', 'tokenId', 'workflowId', 'runId', 'taskId', 'scheduleId'].map((id) => [
      id,
      randomUUID(),
    ]),
  ),
  version: '1',
  type: 'demo.extract',
});

before(async () => {
  engine = await TestEngine.start();
  tenant = await engine.tenant();
  const { owner } = tenant;
  const member = (role: string) => engine.api.member(owner, tenant.id, `r-${role}`, role);
  people = {
    viewer: await member('viewer'),
    editor: await member('editor'),
    admin: await member('admin'),
    owner,
  };
  const [runId = ''] = await engine.runs(tenant, [{ id: 'a' }]);
  await engine.cancel(tenant, runId); // So that its event stream ends by itself.
  const row = async (text: string): Promise<string> =>
    String(Object.values((await engine.api.database.admin(text)).rows[0] ?? {})[0]);
  const workflowId = await row('SELECT workflow_id FROM relay.workflow_runs');
  const created = await owner.call('POST', `/tenants/${tenant.id}/schedules`, {
    ...schedule,
    workflowId,
  });
  real = {
    ...madeUp(),
    workflowId,
    runId,
    userId: people.viewer.id,
    taskId: await row('SELECT id FROM relay.task_runs'),
    scheduleId: field(created.body, 'id'),
    tokenId: (await engine.api.tokenFor(owner, tenant.id, ['run:read'])).id,
  };
});
after(async () => {
  await engine.stop();
});

type Call = (method: Method, path: string, body?: object, headers?: Headers) => Promise<Answer>;
const send = ([route, , , body]: Row, call: Call, ids: Record<string, string>): Promise<Answer> => {
  const [method = '', path = ''] = route.split(' ');
  const filled = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => ids[name] ?? '');
  return call(
    method as Method,
    `/tenants/${tenant.id}${filled(path)}`,
    body && (JSON.parse(filled(JSON.stringify(body))) as object),
    { 'idempotency-key': randomUUID(), 'if-match': '"1"' },
  );
};
const withHeaders =
  (base: Headers): Call =>
  (method, path, body, headers) =>
    engine.api.send(method, `/api/v1${path}`, { ...headers, ...base }, body);
const code = ({ body }: Answer) => field(body, 'code');
const isChange = ([route]: Row) => !route.startsWith('GET');
/** Everything except the audit log, which must grow. */
const stored = async (): Promise<string> => {
  const tables = await engine.api.database.admin(
    `SELECT format('relay.%I', tablename) AS name FROM pg_tables
     WHERE schemaname = 'relay' AND tablename NOT IN ('audit_events', 'user_sessions', 'api_tokens')
     ORDER BY 1`,
  );
  const parts = tables.rows.map(
    ({ name }) => `(SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) FROM ${String(name)} t)`,
  );
  const found = await engine.api.database.admin(`SELECT concat_ws(',', ${parts.join()}) AS all`);
  return String(found.rows[0]?.['all']);
};

it('the table names every route', async () => {
  const file = JSON.parse(await readFile('docs/api/openapi.json', 'utf8')) as {
    paths: Record<string, object>;
  };
  const base = '/api/v1/tenants/{tenantId}';
  const all = Object.entries(file.paths).flatMap(([path, methods]) =>
    Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
  );
  const outside = all.filter((route) => !route.includes(base));
  assert.deepEqual(outside, [
    'GET /auth/login',
    'GET /auth/callback',
    'POST /auth/logout',
    'GET /api/v1/me',
    'POST /api/v1/tenants',
  ]);
  const inside = all
    .filter((route) => route.includes(base))
    .map((route) => route.replace(base, ''));
  assert.deepEqual(inside.sort(), table.map(([route]) => route).sort());
});

describe('every route', () => {
  it('is closed to people outside, who also cannot learn that the workspace exists', async () => {
    const stranger = await engine.api.person('r-stranger');
    const other = await engine.tenant();
    const foreign = await engine.api.tokenFor(other.owner, other.id, [...scopes]);
    const before = await stored();
    for (const row of table) {
      const nobody = await send(row, withHeaders({}), real);
      assert.deepEqual([nobody.status, code(nobody)], [401, 'UNAUTHENTICATED'], row[0]);
      const token = withHeaders({ authorization: `Bearer ${foreign.secret}` });
      for (const call of [stranger.call, token]) {
        const answer = await send(row, call, real);
        assert.deepEqual([answer.status, code(answer)], [404, 'NOT_FOUND'], row[0]);
      }
    }
    assert.equal(await stored(), before);
  });

  it('is open from one role upwards, and to tokens with one scope', async () => {
    const before = await stored();
    for (const row of table) {
      const [route, least, scope] = row;
      const callers: [string, boolean, Call][] = roles.map((role) => [
        role,
        roles.indexOf(role) >= roles.indexOf(least),
        people[role].call,
      ]);
      for (const one of scopes) {
        const { secret } = await engine.api.tokenFor(tenant.owner, tenant.id, [one]);
        callers.push([one, one === scope, withHeaders({ authorization: `Bearer ${secret}` })]);
      }
      for (const [name, allowed, call] of callers) {
        if (!allowed) {
          const refused = await send(row, call, real);
          assert.deepEqual(
            [refused.status, code(refused)],
            [403, 'FORBIDDEN'],
            `${route}: ${name}`,
          );
        } else if (!isChange(row)) {
          assert.equal(await stored(), before, `${route}: ${name}`);
          if (route.endsWith('/stream')) continue; // Not JSON. It has tests of its own.
          assert.equal((await send(row, call, real)).status, 200, `${route}: ${name}`);
        } else if (/\{(?!type)/.test(route)) {
          // Allowed, but it changes nothing, because the thing does not exist.
          const answer = await send(row, call, madeUp());
          assert.deepEqual([answer.status, code(answer)], [404, 'NOT_FOUND'], `${route}: ${name}`);
        }
      }
    }
    assert.equal(await stored(), before);
  });

  it('that changes something refuses a request from another website', async () => {
    const before = await stored();
    const { cookie, csrf } = tenant.owner;
    for (const row of table.filter(isChange)) {
      const withoutToken = await send(row, withHeaders({ cookie }), real);
      assert.equal(withoutToken.status, 403, row[0]);
      const origin = { cookie, 'x-csrf-token': csrf, origin: 'https://evil.test' };
      assert.equal((await send(row, withHeaders(origin), real)).status, 403, row[0]);
    }
    assert.equal(await stored(), before);
  });
});

describe('hostile text', () => {
  const hostile = [
    `'; DROP TABLE relay.tenants; --`,
    `" OR 1=1 --`,
    `$1 \\'; SELECT pg_sleep(9)`,
    'null\u0000byte',
    'half \ud800 character',
    '__proto__',
    '../../etc/passwd',
    '<script>alert(1)</script>',
    '9'.repeat(5_000),
  ];
  /** Copies of the value in which one text after the other is replaced. */
  const spoiled = (value: unknown, text: string): unknown[] => {
    if (typeof value === 'string') return [text];
    if (typeof value !== 'object' || value === null) return [];
    if (Array.isArray(value)) {
      return value.flatMap((item: unknown, index) =>
        spoiled(item, text).map((one): unknown => value.with(index, one)),
      );
    }
    return Object.entries(value).flatMap(([key, item]: [string, unknown]) => [
      ...spoiled(item, text).map((one) => ({ ...value, [key]: one })),
      { ...value, [text]: item },
    ]);
  };

  it('is an error of the caller or plain text, in every place of every route', async () => {
    const parameters = JSON.parse(await readFile('docs/api/openapi.json', 'utf8')) as {
      paths: Record<string, Record<string, { parameters?: { in: string; name: string }[] }>>;
    };
    const tables = () =>
      engine.api.database.admin(
        `SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'relay')::integer AS tables,
           (SELECT count(*) FROM relay.memberships)::integer AS members`,
      );
    const before = (await tables()).rows;
    let sent = 0;
    const check = async (row: Row, ids: Record<string, string>, query = '', headers = {}) => {
      const call: Call = (method, path, body, more) =>
        tenant.owner.call(method, path + query, body, { ...more, ...headers });
      const answer = await send(row, call, ids).catch((error: unknown) => error as Error);
      sent += 1;
      // The event stream of a finished run is not JSON.
      if (answer instanceof Error) assert.match(answer.message, /JSON/, row[0]);
      else
        assert.ok(
          answer.status < 500,
          `${row[0]} ${query} ${JSON.stringify([row[3], headers, answer.body])}`,
        );
    };
    for (const text of hostile) {
      const encoded = Buffer.from(text).toString('latin1');
      const inAddress = encodeURIComponent(text.toWellFormed());
      for (const row of table) {
        const [route, , , body] = row;
        const [method = '', path = ''] = route.split(' ');
        for (const [, name = ''] of path.matchAll(/\{(\w+)\}/g)) {
          await check([route, 'owner', null, body], { ...madeUp(), [name]: inAddress });
        }
        const known = parameters.paths[`/api/v1/tenants/{tenantId}${path}`]?.[method.toLowerCase()];
        for (const { in: place, name } of known?.parameters ?? []) {
          if (place === 'query') await check(row, real, `?${name}=${inAddress}`);
        }
        if (method !== 'GET' && !/[\0\n]/.test(encoded)) {
          await check(row, madeUp(), '', { 'idempotency-key': encoded, 'if-match': encoded });
        }
        for (const one of spoiled(body, text)) {
          await check([route, 'owner', null, one as object], { ...real, userId: randomUUID() });
        }
      }
    }
    assert.ok(sent > 1_000, String(sent));
    assert.deepEqual((await tables()).rows, before);
  });

  it('does not mean unusual text, which is kept as it is', async () => {
    const name = 'Zoë’s 🚀 工作流';
    const path = `/tenants/${tenant.id}/schedules`;
    const body = { ...schedule, name, workflowId: real['workflowId'] };
    const created = await tenant.owner.call('POST', path, body);
    assert.equal(created.status, 201);
    const found = await tenant.owner.call('GET', `${path}/${field(created.body, 'id')}`);
    assert.equal(field(found.body, 'name'), name);
  });
});

describe('the audit log', () => {
  /** What each route that changes something writes. In an order in which each has work to do. */
  const actions: readonly (readonly [route: string, action: string])[] = [
    ['PUT /members/{userId}', 'member.put'],
    ['DELETE /members/{userId}', 'member.remove'],
    ['POST /api-tokens', 'token.create'],
    ['DELETE /api-tokens/{tokenId}', 'token.revoke'],
    ['PUT /limits/task-types/{type}', 'limit.task_type.put'],
    ['DELETE /limits/task-types/{type}', 'limit.task_type.remove'],
    ['POST /workflows', 'workflow.create'],
    ['PATCH /workflows/{workflowId}/draft', 'workflow.draft.update'],
    ['POST /workflows/{workflowId}/publish', 'workflow.publish'],
    ['POST /workflows/{workflowId}/runs', 'run.start'],
    ['POST /runs/{runId}/pause', 'run.pause'],
    ['POST /runs/{runId}/resume', 'run.resume'],
    ['POST /runs/{runId}/cancel', 'run.cancel'],
    ['POST /runs/{runId}/rerun', 'run.rerun'],
    ['POST /schedules', 'schedule.create'],
    ['PUT /schedules/{scheduleId}', 'schedule.update'],
    ['POST /schedules/{scheduleId}/disable', 'schedule.disable'],
    ['POST /schedules/{scheduleId}/enable', 'schedule.enable'],
    ['DELETE /schedules/{scheduleId}', 'schedule.delete'],
  ];

  it('names who used each route that changes something', async () => {
    // Checks a draft, and changes nothing.
    const reading = ['POST /workflows/{workflowId}/validate'];
    assert.deepEqual(
      [...actions.map(([route]) => route), ...reading].sort(),
      table
        .map(([route]) => route)
        .filter((route) => !route.startsWith('GET '))
        .sort(),
      'a new route that changes something needs a line above',
    );
    const own = await engine.tenant();
    const member = await engine.api.member(own.owner, own.id, 'audited', 'viewer');
    const ids: Record<string, string> = { userId: member.id, type: 'demo.extract' };
    const revision = async (path: string) =>
      String(((await own.owner.call('GET', path)).body as { revision: number }).revision);
    for (const [route, action] of actions) {
      const [method = '', path = ''] = route.split(' ');
      const fill = (text: string) =>
        text.replace(/\{(\w+)\}/g, (_, name: string) => ids[name] ?? assert.fail(name));
      const body = table.find(([known]) => known === route)?.[3];
      const headers: Record<string, string> = { 'idempotency-key': randomUUID() };
      const url = `/tenants/${own.id}${fill(path)}`;
      if (/draft$|publish$/.test(path)) {
        headers['if-match'] = `"${await revision(url.replace(/publish$/, 'draft'))}"`;
      } else if (route === 'PUT /schedules/{scheduleId}') {
        headers['if-match'] = `"${await revision(url)}"`;
      }
      const count = async () =>
        (
          await engine.api.database.admin(
            `SELECT count(*)::int AS n FROM relay.audit_events WHERE tenant_id = $1
             AND action = $2 AND outcome = 'ALLOWED' AND actor_id = $3`,
            [own.id, action, own.owner.id],
          )
        ).rows[0]?.['n'];
      const before = Number(await count());
      const payload = body && (JSON.parse(fill(JSON.stringify(body))) as object);
      const answer = await own.owner.call(method as Method, url, payload, headers);
      assert.ok(answer.status < 300, `${route}: ${answer.status} ${JSON.stringify(answer.body)}`);
      assert.equal(await count(), before + 1, `${route} leaves one entry ${action}`);
      const made = /^POST \/(api-tokens|workflows|schedules)$|\/runs$/.exec(route);
      const names = { 'api-tokens': 'tokenId', workflows: 'workflowId', schedules: 'scheduleId' };
      if (made !== null) {
        const name = route.endsWith('/runs') ? 'runId' : names[made[1] as keyof typeof names];
        ids[name] = field(answer.body, 'id');
      }
    }
  });
});
