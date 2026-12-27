// Signs in through the local Keycloak the way a browser does, then uses the session.
// Start the stack first with: npm run dev:up:keycloak
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';

// Through the console, as in a browser.
const relay = `http://localhost:${process.env.RELAY_WEB_PORT ?? 3001}`;
const secret = new URL('../infra/.secrets/keycloak_demo_password', import.meta.url);
const jars = new Map();

/** One request. Every name is on this computer, whether or not the system can resolve it. */
function send(method, address, { form, headers = {} } = {}) {
  const url = new URL(address);
  assert.ok(url.hostname === 'localhost' || url.hostname.endsWith('.localhost'), url.hostname);
  const jar = jars.get(url.hostname) ?? new Map();
  jars.set(url.hostname, jar);
  const body = form && new URLSearchParams(form).toString();
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port: url.port,
        method,
        path: `${url.pathname}${url.search}`,
        timeout: 10_000,
        headers: {
          host: url.host,
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
          ...(body && {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': Buffer.byteLength(body),
          }),
          ...headers,
        },
      },
      (response) => {
        for (const cookie of response.headers['set-cookie'] ?? []) {
          const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
          if (value) jar.set(name, value);
          else jar.delete(name);
        }
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode, location: response.headers.location, text });
        });
      },
    );
    outgoing.on('timeout', () => outgoing.destroy(new Error(`${url.host} did not answer`)));
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

function formAction({ text }) {
  const action = /action="([^"]+)"/.exec(text)?.[1];
  assert.ok(action, 'Keycloak showed no login form');
  return action.replaceAll('&amp;', '&');
}

const login = await send('GET', `${relay}/auth/login`);
assert.equal(login.status, 303, login.text);
const page = await send('GET', login.location);
assert.equal(page.status, 200);

const wrong = await send('POST', formAction(page), {
  form: { username: 'demo', password: 'wrong' },
});
assert.equal(wrong.status, 200, 'a wrong password must show the form again');
const password = readFileSync(secret, 'utf8');
const accepted = await send('POST', formAction(wrong), { form: { username: 'demo', password } });
assert.equal(accepted.status, 302);
const callback = await send('GET', accepted.location);
assert.equal(callback.status, 303, callback.text);
assert.equal(new URL(callback.location, relay).href, `${relay}/`, 'the console opens');

const me = await send('GET', `${relay}/api/v1/me`);
assert.equal(me.status, 200, me.text);
const { user, csrfToken } = JSON.parse(me.text);
assert.equal(user.email, 'demo@example.test');
const replayed = await send('GET', accepted.location);
assert.equal(replayed.status, 401, 'a used callback must be refused');
const logout = await send('POST', `${relay}/auth/logout`, {
  headers: { 'x-csrf-token': csrfToken },
});
assert.equal(logout.status, 204, logout.text);
assert.equal((await send('GET', `${relay}/api/v1/me`)).status, 401);
console.log('Signed in through Keycloak, used the session, and signed out.');
