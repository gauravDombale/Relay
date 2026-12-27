import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { registerDevLogin } from '@relay/api/dev-login';
import { createOidcSignIn } from '@relay/api/oidc';
import { buildServer } from '@relay/api/server';
import { AccessService } from '@relay/application';
import { Secret } from '@relay/config';
import {
  createIdentityStore,
  createPool,
  createTenantStores,
  migrate,
  type Pool,
} from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import {
  startDatabase,
  startIdentityProvider,
  type TestDatabase,
  type TestIdentityProvider,
  type TokenChanges,
} from '@relay/test-support';

const origin = 'http://relay.test';
let logs = '';
const logger = createLogger({
  service: 'test',
  level: 'info',
  destination: { write: (line: string) => void (logs += line) },
});
let database: TestDatabase;
let provider: TestIdentityProvider;
let pool: Pool;
let app: FastifyInstance;

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
interface Answer {
  readonly status: number;
  readonly body: unknown;
}

/** Reads one text field from an unknown JSON body. */
function field(body: unknown, name: string): string {
  assert.ok(typeof body === 'object' && body !== null);
  const value: unknown = Reflect.get(body, name);
  assert.ok(typeof value === 'string', `${name} is missing`);
  return value;
}

async function send(
  method: Method,
  url: string,
  headers: Record<string, string>,
  payload?: object,
): Promise<Answer> {
  const response = await app.inject({ method, url, headers, ...(payload && { payload }) });
  const body: unknown = response.body === '' ? undefined : response.json();
  return { status: response.statusCode, body };
}

interface Person {
  readonly id: string;
  readonly cookie: string;
  readonly csrf: string;
  readonly call: (method: Method, path: string, payload?: object) => Promise<Answer>;
}

async function signedIn(cookie: string): Promise<Person> {
  const me = await send('GET', '/api/v1/me', { cookie });
  assert.equal(me.status, 200);
  assert.ok(typeof me.body === 'object' && me.body !== null && 'user' in me.body);
  const csrf = field(me.body, 'csrfToken');
  return {
    id: field(me.body.user, 'id'),
    cookie,
    csrf,
    call: (method, path, payload) =>
      send(method, `/api/v1${path}`, { cookie, 'x-csrf-token': csrf }, payload),
  };
}

async function person(name: string): Promise<Person> {
  const response = await app.inject({
    method: 'POST',
    url: '/auth/dev-login',
    payload: { name },
  });
  assert.equal(response.statusCode, 204);
  const cookie = response.cookies.find(({ name }) => name === 'relay_session');
  assert.ok(cookie);
  return signedIn(`relay_session=${cookie.value}`);
}

async function tenantOf(owner: Person): Promise<string> {
  const created = await owner.call('POST', '/tenants', { name: 'Acme' });
  assert.equal(created.status, 201);
  return field(created.body, 'id');
}

async function tokenFor(owner: Person, tenant: string, scopes: string[]) {
  const created = await owner.call('POST', `/tenants/${tenant}/api-tokens`, { name: 'ci', scopes });
  assert.equal(created.status, 201);
  return { id: field(created.body, 'id'), secret: field(created.body, 'secret') };
}

function assertProblem(answer: Answer, status: number, code: string): void {
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.equal(field(answer.body, 'code'), code);
}

before(async () => {
  [database, provider] = await Promise.all([startDatabase(), startIdentityProvider()]);
  await migrate(database.config('migrator'), logger);
  pool = createPool(database.config('api'), 'relay-test', logger);
  app = await buildServer({
    logger,
    probe: () => Promise.resolve({ ready: true, checks: {} }),
    api: {
      identities: createIdentityStore(pool),
      access: new AccessService(createTenantStores(pool)),
      publicOrigin: origin,
      signIn: createOidcSignIn(
        {
          issuer: provider.issuer,
          clientId: provider.clientId,
          clientSecret: new Secret(provider.clientSecret),
        },
        origin,
      ),
      devLogin: registerDevLogin,
    },
  });
});
after(async () => {
  await app.close();
  await pool.end();
  await Promise.all([database.stop(), provider.stop()]);
});

describe('signing in with the identity provider', () => {
  async function begin() {
    const response = await app.inject({ method: 'GET', url: '/auth/login' });
    assert.equal(response.statusCode, 303);
    const cookie = response.cookies.find(({ name }) => name === 'relay_login');
    assert.ok(cookie);
    assert.equal(cookie.httpOnly, true);
    return {
      url: new URL(response.headers.location ?? ''),
      cookie: `relay_login=${cookie.value}`,
    };
  }
  const finish = (callback: URL, cookie: string) =>
    app.inject({
      method: 'GET',
      url: `${callback.pathname}${callback.search}`,
      headers: { cookie },
    });
  const refused = async (callback: URL, cookie: string) => {
    const response = await finish(callback, cookie);
    assert.equal(response.statusCode, 401, response.body);
    assert.ok(!response.cookies.some(({ name }) => name === 'relay_session'));
  };

  it('creates a session, and the same subject is always the same user', async () => {
    const ids: string[] = [];
    for (let round = 0; round < 2; round += 1) {
      const { url, cookie } = await begin();
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      const response = await finish(provider.approve(url, 'oidc-ana'), cookie);
      assert.equal(response.statusCode, 303, response.body);
      const session = response.cookies.find(({ name }) => name === 'relay_session');
      assert.ok(session);
      assert.equal(session.httpOnly, true);
      assert.equal(session.sameSite, 'Lax');
      ids.push((await signedIn(`relay_session=${session.value}`)).id);
    }
    assert.equal(ids[0], ids[1]);
  });

  const past = Math.floor(Date.now() / 1000) - 3_600;
  const badTokens: Record<string, TokenChanges> = {
    'an unknown signing key': { wrongKey: true },
    'another audience': { claims: { aud: 'someone-else' } },
    'another issuer': { claims: { iss: 'https://evil.test' } },
    'another nonce': { claims: { nonce: 'replayed' } },
    'no nonce': { claims: { nonce: undefined } },
    'an expired token': { claims: { iat: past - 300, exp: past } },
  };
  for (const [name, changes] of Object.entries(badTokens)) {
    it(`refuses an ID token with ${name}`, async () => {
      const { url, cookie } = await begin();
      await refused(provider.approve(url, 'oidc-eve', changes), cookie);
    });
  }

  it('refuses a callback from another browser, a changed state and a reused code', async () => {
    const first = await begin();
    const second = await begin();
    await refused(provider.approve(first.url, 'oidc-eve'), ''); // No sign-in in this browser.
    await refused(provider.approve(first.url, 'oidc-eve'), second.cookie);
    const callback = provider.approve(first.url, 'oidc-eve');
    const changed = new URL(callback);
    changed.searchParams.set('state', 'changed');
    await refused(changed, first.cookie);
    assert.equal((await finish(callback, first.cookie)).statusCode, 303);
    await refused(callback, first.cookie);
  });

  it('does not trust an unverified email address', async () => {
    const { url, cookie } = await begin();
    const callback = provider.approve(url, 'oidc-unverified', {
      claims: { email_verified: false },
    });
    assert.equal((await finish(callback, cookie)).statusCode, 303);
    const stored = await database.admin(
      "SELECT email FROM relay.users WHERE subject = 'oidc-unverified'",
    );
    assert.deepEqual(stored.rows, [{ email: null }]);
  });
});

describe('sessions', () => {
  it('are required, and end at logout and at expiry', async () => {
    assertProblem(await send('GET', '/api/v1/me', {}), 401, 'UNAUTHENTICATED');
    const guessed = `relay_session=${'A'.repeat(43)}`;
    assertProblem(await send('GET', '/api/v1/me', { cookie: guessed }), 401, 'UNAUTHENTICATED');

    const ana = await person('ana');
    const { cookie, csrf } = ana;
    const out = await send('POST', '/auth/logout', { cookie, 'x-csrf-token': csrf });
    assert.equal(out.status, 204);
    assertProblem(await ana.call('GET', '/me'), 401, 'UNAUTHENTICATED');

    const ben = await person('ben');
    await database.admin(
      `UPDATE relay.user_sessions SET created_at = created_at - interval '9 hours',
         expires_at = expires_at - interval '9 hours' WHERE user_id = $1`,
      [ben.id],
    );
    assertProblem(await ben.call('GET', '/me'), 401, 'UNAUTHENTICATED');
  });

  it('cannot be used by another site to make changes', async () => {
    const ana = await person('ana');
    const other = await person('ben');
    const attempts: Record<string, string>[] = [
      {},
      { 'x-csrf-token': 'wrong' },
      { 'x-csrf-token': other.csrf },
      { 'x-csrf-token': ana.csrf, origin: 'https://evil.test' },
    ];
    for (const headers of attempts) {
      const answer = await send(
        'POST',
        '/api/v1/tenants',
        { cookie: ana.cookie, ...headers },
        { name: 'x' },
      );
      assertProblem(answer, 403, 'CSRF_REJECTED');
    }
    assert.equal((await ana.call('GET', '/me')).status, 200);
  });
});

describe('API tokens', () => {
  it('work only in their tenant, and stop when revoked or expired', async () => {
    const owner = await person('token-owner');
    const tenant = await tenantOf(owner);
    const other = await tenantOf(owner);
    const { id, secret } = await tokenFor(owner, tenant, ['run:read']);
    const headers = { authorization: `Bearer ${secret}` };
    assert.equal((await send('GET', '/api/v1/me', headers)).status, 200);

    const members = (tenantId: string) => `/api/v1/tenants/${tenantId}/members`;
    assertProblem(await send('GET', members(tenant), headers), 403, 'FORBIDDEN');
    assertProblem(await send('GET', members(other), headers), 404, 'NOT_FOUND');
    assertProblem(await send('POST', '/api/v1/tenants', headers, { name: 'x' }), 403, 'FORBIDDEN');

    const listed = await owner.call('GET', `/tenants/${tenant}/api-tokens`);
    assert.ok(!JSON.stringify(listed.body).includes(secret));

    const expiring = await tokenFor(owner, tenant, ['run:read']);
    await database.admin(
      `UPDATE relay.api_tokens SET created_at = created_at - interval '100 days',
         expires_at = expires_at - interval '100 days' WHERE id = $1`,
      [expiring.id],
    );
    const expired = { authorization: `Bearer ${expiring.secret}` };
    assertProblem(await send('GET', '/api/v1/me', expired), 401, 'UNAUTHENTICATED');

    const path = `/tenants/${tenant}/api-tokens/${id}`;
    assertProblem(
      await owner.call('DELETE', `/tenants/${other}/api-tokens/${id}`),
      404,
      'NOT_FOUND',
    );
    assert.equal((await owner.call('DELETE', path)).status, 204);
    assertProblem(await send('GET', '/api/v1/me', headers), 401, 'UNAUTHENTICATED');
    assertProblem(await owner.call('DELETE', path), 404, 'NOT_FOUND');
    assert.ok(!logs.includes(secret));
  });

  it('an invalid token is refused even when the cookie is valid', async () => {
    const { cookie } = await person('ana');
    for (const authorization of ['Bearer nope', 'Basic abc', `Bearer rly_${'A'.repeat(43)}`, '']) {
      const answer = await send('GET', '/api/v1/me', { cookie, authorization });
      assertProblem(answer, 401, 'UNAUTHENTICATED');
    }
  });
});

describe('roles', () => {
  it('only owners manage members and tokens, and refusals are audited', async () => {
    const owner = await person('role-owner');
    const tenant = await tenantOf(owner);
    const base = `/tenants/${tenant}`;
    const target = await person('role-target');
    const requests: [Method, string, object?][] = [
      ['GET', `${base}/members`],
      ['PUT', `${base}/members/${target.id}`, { role: 'owner' }],
      ['DELETE', `${base}/members/${owner.id}`],
      ['GET', `${base}/api-tokens`],
      ['POST', `${base}/api-tokens`, { name: 'x', scopes: ['run:read'] }],
      ['DELETE', `${base}/api-tokens/${randomUUID()}`],
    ];
    for (const role of ['admin', 'editor', 'viewer']) {
      const member = await person(`role-${role}`);
      const added = await owner.call('PUT', `${base}/members/${member.id}`, { role });
      assert.equal(added.status, 204);
      for (const [method, path, payload] of requests) {
        assertProblem(await member.call(method, path, payload), 403, 'FORBIDDEN');
      }
    }
    const stranger = await person('role-stranger');
    for (const [method, path, payload] of requests) {
      assertProblem(await stranger.call(method, path, payload), 404, 'NOT_FOUND');
    }
    const audit = await database.admin(
      `SELECT count(*)::int AS refused FROM relay.audit_events
       WHERE tenant_id = $1 AND outcome = 'DENIED'`,
      [tenant],
    );
    assert.deepEqual(audit.rows, [{ refused: 3 * requests.length }]);
  });

  it('a tenant keeps an owner even when two owners leave at once', async () => {
    const first = await person('last-1');
    const second = await person('last-2');
    const tenant = await tenantOf(first);
    const member = (id: string) => `/tenants/${tenant}/members/${id}`;
    assertProblem(await first.call('DELETE', member(first.id)), 409, 'LAST_OWNER');
    assertProblem(await first.call('PUT', member(first.id), { role: 'viewer' }), 409, 'LAST_OWNER');
    assert.equal((await first.call('PUT', member(second.id), { role: 'owner' })).status, 204);

    const answers = await Promise.all(
      [first, second].map((owner) => owner.call('DELETE', member(owner.id))),
    );
    assert.deepEqual(answers.map(({ status }) => status).sort(), [204, 409]);
    const owners = await database.admin(
      "SELECT count(*)::int AS n FROM relay.memberships WHERE tenant_id = $1 AND role = 'owner'",
      [tenant],
    );
    assert.deepEqual(owners.rows, [{ n: 1 }]);
  });
});

it('invalid input is refused with its location, but without its value', async () => {
  const owner = await person('input-owner');
  const canary = 'canary-77d1';
  const answer = await owner.call('POST', '/tenants', { name: 'ok', extra: canary });
  assertProblem(answer, 400, 'INVALID_REQUEST');
  assert.ok(!JSON.stringify(answer.body).includes(canary));
  assert.ok(!logs.includes(canary));
  assertProblem(await owner.call('GET', '/tenants/not-a-uuid/members'), 400, 'INVALID_REQUEST');
});
