import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  startIdentityProvider,
  type TestIdentityProvider,
  type TokenChanges,
} from '@relay/test-support';
import { assertProblem, TestApi, type Method } from '../support/api.ts';

let provider: TestIdentityProvider;
let api: TestApi;

before(async () => {
  provider = await startIdentityProvider();
  api = await TestApi.start(provider);
});
after(async () => {
  await provider.stop(); // First, so that it also stops when the API could not start.
  await api.stop();
});

describe('signing in with the identity provider', () => {
  async function begin() {
    const response = await api.app.inject({ method: 'GET', url: '/auth/login' });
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
    api.app.inject({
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
      ids.push((await api.signedIn(`relay_session=${session.value}`)).id);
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

  it('sends a browser back to the sign-in page, without a session, when it fails', async () => {
    const response = await api.app.inject({
      url: '/auth/callback?code=x&state=y',
      headers: { accept: 'text/html,application/xhtml+xml' },
    });
    assert.equal(response.statusCode, 303);
    assert.equal(response.headers.location, '/sign-in?problem=SIGN_IN_FAILED');
    assert.ok(!response.cookies.some(({ name }) => name === 'relay_session'));
  });

  it('does not trust an unverified email address', async () => {
    const { url, cookie } = await begin();
    const callback = provider.approve(url, 'oidc-unverified', {
      claims: { email_verified: false },
    });
    assert.equal((await finish(callback, cookie)).statusCode, 303);
    const stored = await api.database.admin(
      "SELECT email FROM relay.users WHERE subject = 'oidc-unverified'",
    );
    assert.deepEqual(stored.rows, [{ email: null }]);
  });
});

describe('sessions', () => {
  it('are required, and end at logout and at expiry', async () => {
    assertProblem(await api.send('GET', '/api/v1/me', {}), 401, 'UNAUTHENTICATED');
    const guessed = `relay_session=${'A'.repeat(43)}`;
    assertProblem(await api.send('GET', '/api/v1/me', { cookie: guessed }), 401, 'UNAUTHENTICATED');

    const ana = await api.person('ana');
    const { cookie, csrf } = ana;
    const out = await api.send('POST', '/auth/logout', { cookie, 'x-csrf-token': csrf });
    assert.equal(out.status, 204);
    assertProblem(await ana.call('GET', '/me'), 401, 'UNAUTHENTICATED');

    const ben = await api.person('ben');
    await api.database.admin(
      `UPDATE relay.user_sessions SET created_at = created_at - interval '9 hours',
         expires_at = expires_at - interval '9 hours' WHERE user_id = $1`,
      [ben.id],
    );
    assertProblem(await ben.call('GET', '/me'), 401, 'UNAUTHENTICATED');
  });

  it('cannot be used by another site to make changes', async () => {
    const ana = await api.person('ana');
    const other = await api.person('ben');
    const attempts: Record<string, string>[] = [
      {},
      { 'x-csrf-token': 'wrong' },
      { 'x-csrf-token': other.csrf },
      { 'x-csrf-token': ana.csrf, origin: 'https://evil.test' },
    ];
    for (const headers of attempts) {
      const answer = await api.send(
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
    const owner = await api.person('token-owner');
    const tenant = await api.tenantOf(owner);
    const other = await api.tenantOf(owner);
    const { id, secret } = await api.tokenFor(owner, tenant, ['run:read']);
    const headers = { authorization: `Bearer ${secret}` };
    assert.equal((await api.send('GET', '/api/v1/me', headers)).status, 200);

    const members = (tenantId: string) => `/api/v1/tenants/${tenantId}/members`;
    assertProblem(await api.send('GET', members(tenant), headers), 403, 'FORBIDDEN');
    assertProblem(await api.send('GET', members(other), headers), 404, 'NOT_FOUND');
    assertProblem(
      await api.send('POST', '/api/v1/tenants', headers, { name: 'x' }),
      403,
      'FORBIDDEN',
    );

    const listed = await owner.call('GET', `/tenants/${tenant}/api-tokens`);
    assert.ok(!JSON.stringify(listed.body).includes(secret));

    const expiring = await api.tokenFor(owner, tenant, ['run:read']);
    await api.database.admin(
      `UPDATE relay.api_tokens SET created_at = created_at - interval '100 days',
         expires_at = expires_at - interval '100 days' WHERE id = $1`,
      [expiring.id],
    );
    const expired = { authorization: `Bearer ${expiring.secret}` };
    assertProblem(await api.send('GET', '/api/v1/me', expired), 401, 'UNAUTHENTICATED');

    const path = `/tenants/${tenant}/api-tokens/${id}`;
    assertProblem(
      await owner.call('DELETE', `/tenants/${other}/api-tokens/${id}`),
      404,
      'NOT_FOUND',
    );
    assert.equal((await owner.call('DELETE', path)).status, 204);
    assertProblem(await api.send('GET', '/api/v1/me', headers), 401, 'UNAUTHENTICATED');
    assertProblem(await owner.call('DELETE', path), 404, 'NOT_FOUND');
    assert.ok(!api.logs().includes(secret));
  });

  it('an invalid token is refused even when the cookie is valid', async () => {
    const { cookie } = await api.person('ana');
    for (const authorization of ['Bearer nope', 'Basic abc', `Bearer rly_${'A'.repeat(43)}`, '']) {
      const answer = await api.send('GET', '/api/v1/me', { cookie, authorization });
      assertProblem(answer, 401, 'UNAUTHENTICATED');
    }
  });
});

describe('roles', () => {
  it('only owners manage members and tokens, and refusals are audited', async () => {
    const owner = await api.person('role-owner');
    const tenant = await api.tenantOf(owner);
    const base = `/tenants/${tenant}`;
    const target = await api.person('role-target');
    const requests: [Method, string, object?][] = [
      ['GET', `${base}/members`],
      ['PUT', `${base}/members/${target.id}`, { role: 'owner' }],
      ['DELETE', `${base}/members/${owner.id}`],
      ['GET', `${base}/api-tokens`],
      ['POST', `${base}/api-tokens`, { name: 'x', scopes: ['run:read'] }],
      ['DELETE', `${base}/api-tokens/${randomUUID()}`],
    ];
    for (const role of ['admin', 'editor', 'viewer']) {
      const member = await api.member(owner, tenant, `role-${role}`, role);
      for (const [method, path, payload] of requests) {
        assertProblem(await member.call(method, path, payload), 403, 'FORBIDDEN');
      }
    }
    const stranger = await api.person('role-stranger');
    for (const [method, path, payload] of requests) {
      assertProblem(await stranger.call(method, path, payload), 404, 'NOT_FOUND');
    }
    const audit = await api.database.admin(
      `SELECT count(*)::int AS refused FROM relay.audit_events
       WHERE tenant_id = $1 AND outcome = 'DENIED'`,
      [tenant],
    );
    assert.deepEqual(audit.rows, [{ refused: 3 * requests.length }]);
  });

  it('a tenant keeps an owner even when two owners leave at once', async () => {
    const first = await api.person('last-1');
    const second = await api.person('last-2');
    const tenant = await api.tenantOf(first);
    const member = (id: string) => `/tenants/${tenant}/members/${id}`;
    assertProblem(await first.call('DELETE', member(first.id)), 409, 'LAST_OWNER');
    assertProblem(await first.call('PUT', member(first.id), { role: 'viewer' }), 409, 'LAST_OWNER');
    assert.equal((await first.call('PUT', member(second.id), { role: 'owner' })).status, 204);

    const answers = await Promise.all(
      [first, second].map((owner) => owner.call('DELETE', member(owner.id))),
    );
    assert.deepEqual(answers.map(({ status }) => status).sort(), [204, 409]);
    const owners = await api.database.admin(
      "SELECT count(*)::int AS n FROM relay.memberships WHERE tenant_id = $1 AND role = 'owner'",
      [tenant],
    );
    assert.deepEqual(owners.rows, [{ n: 1 }]);
  });
});

it('invalid input is refused with its location, but without its value', async () => {
  const owner = await api.person('input-owner');
  const canary = 'canary-77d1';
  const answer = await owner.call('POST', '/tenants', { name: 'ok', extra: canary });
  assertProblem(answer, 400, 'INVALID_REQUEST');
  assert.ok(!JSON.stringify(answer.body).includes(canary));
  assert.ok(!api.logs().includes(canary));
  assertProblem(await owner.call('GET', '/tenants/not-a-uuid/members'), 400, 'INVALID_REQUEST');
});
