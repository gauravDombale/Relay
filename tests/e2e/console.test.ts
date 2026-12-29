import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { createRecoveryQueue } from '@relay/persistence';
import { field } from '../support/api.ts';
import { TestEngine, waitFor, type TestNode, type TestTenant } from '../support/engine.ts';
import {
  environment,
  freePort,
  startConsole,
  startProcess,
  type RunningProcess,
  type Service,
} from '../support/processes.ts';

// A real browser, the built console, and the real API, scheduler and workers.

const visible = expect.configure({ timeout: 10_000 });
const screenshots = process.env['E2E_SCREENSHOTS'];

let engine: TestEngine;
let browser: Browser;
let apiPort: number;
let origin: string;
let api: RunningProcess;
let web: RunningProcess;
let workers: RunningProcess[] = [];

before(async () => {
  engine = await TestEngine.start();
  apiPort = await freePort();
  const webPort = await freePort();
  origin = `http://127.0.0.1:${webPort}`;
  api = await launch('api');
  web = startConsole(webPort, `http://127.0.0.1:${apiPort}`);
  await waitFor('the console to start', () =>
    fetch(`${origin}/health/live`).then(
      ({ ok }) => ok || undefined,
      () => undefined,
    ),
  );
  browser = await chromium.launch();
});
after(async () => {
  await browser.close();
  for (const { child } of [api, web]) child.kill('SIGKILL');
  await Promise.all([api.exited, web.exited]);
  await engine.stop();
});
afterEach(async () => {
  for (const { child } of workers) child.kill('SIGKILL');
  await Promise.all(workers.map(({ exited }) => exited));
  workers = [];
  for (const context of browser.contexts()) await context.close();
});

async function launch(service: Service): Promise<RunningProcess> {
  const port = service === 'api' ? apiPort : await freePort();
  const started = startProcess(service, {
    ...environment(engine.api.database, service, port),
    WORKER_LEASE_MS: '3000',
    WORKER_HEARTBEAT_MS: '1000',
    SCHEDULER_SWEEP_MS: '200',
    SCHEDULER_RECONCILE_MS: '500',
    ...(service === 'api' && { PUBLIC_ORIGIN: origin, DEV_LOGIN: 'enabled' }),
  });
  await waitFor(`the ${service} to start`, () =>
    Promise.resolve(started.output().includes('service started') || undefined),
  );
  return started;
}
async function launchWorker(service: 'worker' | 'scheduler'): Promise<RunningProcess> {
  const started = await launch(service);
  workers.push(started);
  return started;
}

/** A new browser profile. Reports everything the content security policy blocked. */
async function open(options: { colorScheme?: 'dark'; width?: number } = {}) {
  const { width = 1280, colorScheme = 'light' } = options;
  const context = await browser.newContext({ colorScheme, viewport: { width, height: 900 } });
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (message) => {
    if (/content security policy/i.test(message.text())) problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  return { page, problems };
}

async function signIn(page: Page, name: string): Promise<void> {
  await page.goto(`${origin}/`);
  await page.waitForURL(`${origin}/sign-in`);
  await page.getByLabel('Name').fill(name);
  await page.getByRole('button', { name: 'Sign in with this name' }).click();
  await visible(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible();
}

async function viewerOf(tenant: TestTenant): Promise<string> {
  const name = `v-${randomUUID().slice(0, 8)}`;
  await engine.api.member(tenant.owner, tenant.id, name, 'viewer');
  return name;
}

async function capture(page: Page, name: string): Promise<void> {
  if (screenshots === undefined) return;
  await page.screenshot({ path: `${screenshots}/${name}.png`, fullPage: true });
}

const slow = { durationMs: 1_500 };
const diamond: TestNode[] = [
  { id: 'fetch', type: 'demo.fetch' },
  { id: 'extract', dependsOn: ['fetch'], config: slow },
  { id: 'classify', type: 'demo.classify', dependsOn: ['fetch'], config: slow },
  { id: 'notify', type: 'demo.notify', dependsOn: ['extract', 'classify'] },
];

describe('the console', () => {
  it('lets a viewer follow a run that recovers from a killed worker', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, diamond);
    assert.ok(run);
    const { page, problems } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.getByRole('link', { name: 'Acme' }).click();
    await page
      .getByRole('row', { name: /Queued/ })
      .getByRole('link', { name: 'Test' })
      .click();
    await visible(page.getByText('Run accepted')).toBeVisible();
    // Set in the page, and gone after a reload. The rest must arrive without one.
    await page.evaluate(() => Reflect.set(globalThis, 'sameDocument', true));

    const started = await Promise.all([launchWorker('worker'), launchWorker('worker')]);
    await launchWorker('scheduler');
    const lane = await waitFor('a slow task to start', async () => {
      const task = await engine.api.database.admin(
        `SELECT node_id, lease_owner FROM relay.task_runs
         WHERE run_id = $1 AND state = 'RUNNING' AND node_id <> 'fetch' LIMIT 1`,
        [run],
      );
      return task.rows[0];
    });
    const victim = started.find(({ output }) => output().includes(String(lane['lease_owner'])));
    assert.ok(victim, 'the owner is one of our processes');
    victim.child.kill('SIGKILL');
    await victim.exited;

    const node = String(lane['node_id']);
    const bars = page.locator(`[data-node="${node}"] [data-outcome]`);
    await visible(bars.first()).toHaveAttribute('data-outcome', 'LEASE_EXPIRED');
    await expect(page.locator('dd [data-status="SUCCEEDED"]')).toBeVisible({ timeout: 40_000 });
    await visible(bars.last()).toHaveAttribute('data-outcome', 'SUCCEEDED');
    assert.equal(await bars.count(), 2, 'the lost attempt stays visible');
    await visible(page.getByText(`${node}: attempt 1 was lost`)).toBeVisible();
    await visible(page.getByText('Relay rejects it')).toBeVisible();
    assert.equal(
      await page.evaluate(() => Reflect.get(globalThis, 'sameDocument') as unknown),
      true,
    );

    // The page shows every stored event, and nothing else.
    const stored = await engine.events(run);
    const rows = page.locator('section[aria-labelledby="events"] tbody tr');
    await visible(rows).toHaveCount(stored.length);

    // The details open with the keyboard too.
    await bars.first().focus();
    await visible(page.locator('.tip')).toContainText('Worker lost');
    await capture(page, 'run-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture(page, 'run-dark');
    await page.setViewportSize({ width: 390, height: 800 });
    await capture(page, 'run-narrow');
    assert.deepEqual(problems, []);
  });

  it('stops asking when a run has finished', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'only' }]);
    assert.ok(run);
    assert.equal((await engine.cancel(tenant, run)).status, 200);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await visible(page.locator('dd [data-status="CANCELLED"]')).toBeVisible();
    let requests = 0;
    page.on('request', (request) => (requests += Number(request.url().includes('/api/'))));
    // Longer than two intervals. This proves an absence, so there is nothing to wait for.
    await page.waitForTimeout(4_500);
    assert.equal(requests, 0);
  });

  it('shows a pause, and that nothing waits for a worker meanwhile', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'only' }]);
    assert.ok(run);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    const lane = page.locator('[data-node="only"] .lane-name');
    await visible(lane).toContainText('Waiting for a worker');
    assert.equal((await engine.control(tenant, run, 'pause')).status, 200);
    await visible(page.locator('dd [data-status="PAUSED"]')).toBeVisible();
    await visible(lane).toContainText('Paused');
    assert.equal((await engine.control(tenant, run, 'resume')).status, 200);
    await visible(page.locator('dd [data-status="QUEUED"]')).toBeVisible();
    await visible(lane).toContainText('Waiting for a worker');
    await visible(page.getByText('Run resumed')).toBeVisible();
  });

  it('says when a task waits for a place in its run', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const nodes = [{ id: 'first' }, { id: 'second' }];
    const [run] = await engine.runs(tenant, nodes, 1, {}, { maxActiveTasks: 1 });
    assert.ok(run);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    const lane = page.locator('[data-node="second"] .lane-name');
    await visible(lane).toContainText('Waiting for a free place in this run');
    const worker = randomUUID();
    const [task] = await engine.claim(worker, 1);
    assert.ok(task);
    await engine.succeed(worker, task);
    await visible(lane).toContainText('Waiting for a worker');
  });

  it('says when a run ended because of its time limit', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'a' }], 1, {}, { runTimeoutMs: 1_000 });
    assert.ok(run);
    const queue = createRecoveryQueue(engine.schedulerPool);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await waitFor('the timeout', async () =>
      (await queue.expireRun({ tenantId: tenant.id, runId: run })) ? true : undefined,
    );
    await visible(page.locator('main')).toContainText('The run passed its time limit');
  });

  it('shows what a rerun kept, and leads to the earlier run', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [source] = await engine.runs(tenant, [
      { id: 'kept' },
      { id: 'broken', dependsOn: ['kept'] },
    ]);
    assert.ok(source);
    const worker = randomUUID();
    for (const end of ['succeed', 'fail'] as const) {
      const [task] = await engine.claim(worker, 1);
      assert.ok(task);
      await engine[end](worker, task);
    }
    const path = `/tenants/${tenant.id}/runs/${source}/rerun`;
    const key = { 'idempotency-key': randomUUID() };
    const answer = await tenant.owner.call('POST', path, { mode: 'FROM_FAILED' }, key);
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    const { page, problems } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${field(answer.body, 'id')}`);
    const lane = (node: string) => page.locator(`[data-node="${node}"]`);
    await visible(lane('kept')).toContainText('Kept from the earlier run');
    assert.equal(await lane('kept').locator('[data-outcome]').count(), 0);
    await visible(lane('broken')).toContainText('Waiting for a worker');
    await visible(page.getByText('to run what did not succeed')).toBeVisible();
    await capture(page, 'rerun');
    await page.getByRole('link', { name: source }).click();
    await visible(page.locator('dd [data-status="FAILED"]')).toBeVisible();
    await visible(lane('kept').locator('[data-outcome]')).toHaveAttribute(
      'data-outcome',
      'SUCCEEDED',
    );
    assert.equal(await page.getByText('Kept from the earlier run').count(), 0);
    assert.deepEqual(problems, []);
  });

  it('shows nothing of another tenant', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'private' }]);
    assert.ok(run);
    const stranger = await engine.api.person(`s-${randomUUID().slice(0, 8)}`);
    const { displayName } = (
      (await stranger.call('GET', '/me')).body as { user: { displayName: string } }
    ).user;
    const { page } = await open();
    await signIn(page, displayName);
    await visible(page.getByText('You are not a member of any workspace yet')).toBeVisible();
    for (const path of ['runs', `runs/${run}`]) {
      const answers: number[] = [];
      page.on('response', (response) => {
        if (response.url().includes('/tenants/')) answers.push(response.status());
      });
      await page.goto(`${origin}/t/${tenant.id}/${path}`);
      await visible(page.locator('.notice')).toContainText('do not have access');
      assert.ok(answers.length > 0 && answers.every((status) => status === 404), String(answers));
      const text = await page.locator('main').innerText();
      assert.doesNotMatch(text, /private|Acme|Queued/);
      page.removeAllListeners('response');
    }
  });

  it('shows nothing without a session, and nothing after signing out', async () => {
    const tenant = await engine.tenant();
    const { page } = await open();
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await page.waitForURL(`${origin}/sign-in`);

    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await visible(page.getByText('No runs here')).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(`${origin}/sign-in`);
    assert.deepEqual(
      (await page.context().cookies()).filter(({ name }) => name.includes('session')),
      [],
    );
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await page.waitForURL(`${origin}/sign-in`);
  });

  it('explains a sign-in that failed, in its own words', async () => {
    const { page } = await open();
    await page.goto(`${origin}/auth/callback?code=x&state=y`);
    await visible(page.locator('.notice')).toHaveText('Signing in failed. Please start again.');
    // This API has no identity provider.
    await page.getByRole('link', { name: 'Sign in' }).click();
    await visible(page.locator('.notice')).toContainText('not available right now');
    await page.goto(`${origin}/sign-in?problem=Call%20this%20number`);
    assert.equal(await page.locator('.notice').count(), 0);
  });

  it('shows hostile text as text, and blocks scripts without a nonce', async () => {
    const hostile = `<img src=x onerror="window.hacked=1"><script>window.hacked=1</script>`;
    const tenant = await engine.tenant();
    const base = `/tenants/${tenant.id}/workflows`;
    const definition = {
      schemaVersion: 1,
      nodes: [{ id: 'only', type: 'demo.extract', handlerVersion: 1 }],
    };
    const created = await tenant.owner.call('POST', base, { name: hostile, definition });
    const workflow = `${base}/${field(created.body, 'id')}`;
    const match = { 'if-match': '"1"' };
    const published = await tenant.owner.call('POST', `${workflow}/publish`, undefined, match);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const key = { 'idempotency-key': randomUUID() };
    const run = field((await tenant.owner.call('POST', `${workflow}/runs`, {}, key)).body, 'id');
    assert.equal((await engine.cancel(tenant, run, { reason: hostile })).status, 200);

    const { page, problems } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await visible(page.getByRole('link', { name: hostile })).toBeVisible();
    const response = await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await visible(page.getByRole('heading', { name: hostile })).toBeVisible();
    await visible(page.locator('dd', { hasText: hostile })).toBeVisible();
    assert.deepEqual(problems, [], 'our own pages need nothing that the policy blocks');

    const policy = (await response?.allHeaders())?.['content-security-policy'] ?? '';
    assert.doesNotMatch(policy, /unsafe/);
    const again = await fetch(`${origin}/sign-in`);
    assert.notEqual(again.headers.get('content-security-policy'), policy, 'a new nonce each time');

    // What an escaping mistake would do. As text, because it runs in the page and not here.
    await page.evaluate(`
      const mistake = document.createElement('div');
      mistake.innerHTML = '<img src="x:" onerror="window.hacked=1">';
      document.body.append(mistake);
    `);
    await waitFor('the policy to block it', () => Promise.resolve(problems[0]));
    assert.equal(
      await page.evaluate(() => Reflect.get(globalThis, 'hacked') as unknown),
      undefined,
    );
  });

  it('says so when the API is gone, and continues when it is back', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'only' }]);
    assert.ok(run);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await visible(page.locator('dd [data-status="QUEUED"]')).toBeVisible();
    api.child.kill('SIGKILL');
    await api.exited;
    await visible(page.getByText('may be out of date')).toBeVisible();
    await visible(page.locator('dd [data-status="QUEUED"]')).toBeVisible();

    api = await launch('api');
    assert.equal((await engine.cancel(tenant, run)).status, 200);
    await expect(page.locator('dd [data-status="CANCELLED"]')).toBeVisible({ timeout: 20_000 });
    assert.equal(await page.getByText('may be out of date').count(), 0);
  });

  it('lists what failed, warns about uncertain effects, and leads to the run', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [run] = await engine.runs(tenant, [{ id: 'plain' }, { id: 'pay', type: 'demo.charge' }]);
    assert.ok(run);
    const worker = randomUUID();
    const message = '<img src=x onerror=alert(1)>';
    for (const task of await engine.claim(worker)) {
      if (task.nodeId === 'plain') {
        const error = { code: 'PERMANENT', message } as const;
        await engine.queue.complete(worker, task, { next: 'FAILED', error });
      } else {
        const error = { code: 'TRANSIENT', message: 'busy' } as const;
        await engine.queue.complete(worker, task, { next: 'RETRY_WAIT', delayMs: 0, error });
      }
    }
    const { page, problems } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await page.getByRole('link', { name: 'Failed tasks' }).click();
    await visible(page.getByRole('heading', { name: 'Failed tasks' })).toBeVisible();
    await visible(page.locator('tbody tr')).toHaveCount(2);
    await visible(page.getByRole('row', { name: /^pay/ })).toContainText('may have happened');
    const plain = page.getByRole('row', { name: /^plain/ });
    await visible(plain).toContainText(message);
    await capture(page, 'failed-light');
    await plain.getByRole('link', { name: 'Test' }).click();
    await page.waitForURL(`${origin}/t/${tenant.id}/runs/${run}`);
    assert.deepEqual(problems, []);
  });

  it('leads through more runs than fit on one page', async () => {
    const tenant = await engine.tenant();
    const runs = await engine.runs(tenant, [{ id: 'only' }], 30);
    const { page } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    const rows = page.locator('tbody tr');
    await visible(rows).toHaveCount(25);
    await capture(page, 'list-light');
    await page.getByRole('link', { name: 'Older runs' }).click();
    await visible(rows).toHaveCount(5);
    await visible(rows.last()).toContainText(runs[0]?.slice(-8) ?? '');
    await page.getByRole('link', { name: 'Newest runs' }).click();
    await visible(rows).toHaveCount(25);
  });
});

describe("the console's server", () => {
  it('does not start with a wrong API address', async () => {
    const started = startConsole(await freePort(), 'api:3000');
    const timer = setTimeout(() => started.child.kill('SIGKILL'), 10_000);
    const { code, signal } = await started.exited;
    clearTimeout(timer);
    assert.deepEqual({ code, signal }, { code: 1, signal: null }, started.output());
    assert.match(started.output(), /API_ORIGIN must be an origin/);
  });
});
