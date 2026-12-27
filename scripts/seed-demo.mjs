// Fills the local stack with a workspace and example runs, through the public API.
// Usage: npm run demo:seed -- [name]   The name is the one you use for the development login.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const name = process.argv[2] ?? 'demo';
const origin = `http://localhost:${process.env.RELAY_WEB_PORT ?? 3001}`;
let cookie = '';
let csrfToken = '';

async function call(method, path, { body, headers, expected = [200, 201, 202, 204] } = {}) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers: {
      cookie,
      ...(csrfToken && { 'x-csrf-token': csrfToken }),
      ...(body && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  }).catch((error) => {
    throw new Error(`${origin} does not answer. Start it with: npm run dev:up`, { cause: error });
  });
  const text = await response.text();
  assert.ok(expected.includes(response.status), `${method} ${path}: ${response.status} ${text}`);
  return { response, data: text && JSON.parse(text) };
}

const retry = (maxAttempts) => ({ maxAttempts, baseDelayMs: 1_000, maxDelayMs: 3_000 });
/** fetch, then extract and classify at the same time, then notify. */
const graph = (changes = {}) => ({
  schemaVersion: 1,
  nodes: [
    { id: 'fetch', type: 'demo.fetch', config: { durationMs: 1_000 } },
    { id: 'extract', type: 'demo.extract', dependsOn: ['fetch'], config: { durationMs: 3_000 } },
    { id: 'classify', type: 'demo.classify', dependsOn: ['fetch'], config: { durationMs: 2_000 } },
    { id: 'notify', type: 'demo.notify', dependsOn: ['extract', 'classify'] },
  ].map((node) => ({ handlerVersion: 1, retry: retry(3), ...node, ...changes[node.id] })),
});
const examples = [
  { name: 'Everything works', definition: graph() },
  {
    name: 'One task needs a retry',
    definition: graph({ classify: { config: { durationMs: 1_000, failFirstAttempts: 1 } } }),
  },
  {
    name: 'One task fails for good',
    definition: graph({
      extract: { retry: retry(2), config: { durationMs: 1_000, failFirstAttempts: 2 } },
    }),
  },
  { name: 'Cancelled on the way', definition: graph(), cancel: 'Example of a cancelled run' },
  {
    name: 'Slow, to watch it live',
    definition: graph({
      extract: { config: { durationMs: 45_000 }, timeoutMs: 120_000 },
      classify: { config: { durationMs: 30_000 }, timeoutMs: 120_000 },
    }),
  },
];

const login = await call('POST', '/auth/dev-login', { body: { name } });
cookie = login.response.headers.getSetCookie()[0].split(';')[0];
const { data: me } = await call('GET', '/api/v1/me');
({ csrfToken } = me);
const workspace =
  me.tenants.find((tenant) => tenant.name === 'Demo') ??
  (await call('POST', '/api/v1/tenants', { body: { name: 'Demo' } })).data;
const base = `/api/v1/tenants/${workspace.id}`;

// A second start adds new runs to the workflows of the first.
const { data: existing } = await call('GET', `${base}/workflows?limit=100`);
for (const example of examples) {
  let workflow = existing.items.find(
    (item) => item.name === example.name && item.latestVersion !== null,
  );
  if (workflow === undefined) {
    const { name: title, definition } = example;
    const created = await call('POST', `${base}/workflows`, { body: { name: title, definition } });
    workflow = created.data;
    await call('POST', `${base}/workflows/${workflow.id}/publish`, {
      headers: { 'if-match': '"1"' },
    });
  }
  const { data: run } = await call('POST', `${base}/workflows/${workflow.id}/runs`, {
    body: { input: {} },
    headers: { 'idempotency-key': randomUUID() },
  });
  if (example.cancel !== undefined) {
    await call('POST', `${base}/runs/${run.id}/cancel`, { body: { reason: example.cancel } });
  }
  console.log(`Started: ${example.name}`);
}
await call('POST', '/auth/logout');
console.log(`Sign in as "${name}" and open ${origin}/t/${workspace.id}/runs`);
