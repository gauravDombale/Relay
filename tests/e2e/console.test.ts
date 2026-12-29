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
    const flows = await tenant.owner.call('GET', `/tenants/${tenant.id}/workflows`);
    const [flow] = (flows.body as { items: { id: string }[] }).items;
    assert.ok(flow);
    const pages = ['', '/edit', '/start'].map((page) => `workflows/${flow.id}${page}`);
    for (const path of ['runs', `runs/${run}`, 'failed-tasks', 'workflows', ...pages]) {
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

describe('live events in the console', () => {
  const isStream = (url: string) => url.includes('/events/stream');
  /** Follows every request to the API that this page makes. */
  function watch(page: Page) {
    const requests: string[] = [];
    const streams: number[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/')) requests.push(request.url());
    });
    page.on('response', (response) => {
      if (isStream(response.url())) streams.push(response.status());
    });
    return { requests, streams };
  }
  const opened = (streams: readonly number[], count = 1) =>
    waitFor('a stream', () => Promise.resolve(streams.length >= count || undefined));
  async function work(): Promise<void> {
    const worker = randomUUID();
    const [task] = await engine.claim(worker, 1);
    assert.ok(task);
    await engine.succeed(worker, task);
  }

  it('arrive while the stream is open, without asking for them', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [run] = await engine.runs(tenant, [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    assert.ok(run);
    const { page, problems } = await open();
    const { requests, streams } = watch(page);
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await opened(streams);
    assert.deepEqual(streams, [200]);
    requests.splice(0);
    const clock = page.locator('dl.facts div', { hasText: 'Running for' }).locator('dd');
    const before = await clock.innerText();
    // Longer than two polls would take. This proves an absence, so there is nothing to wait for.
    await page.waitForTimeout(4_500);
    const meanwhile = [...requests];
    assert.deepEqual(meanwhile, [], 'a quiet run needs no request');
    assert.notEqual(await clock.innerText(), before, 'but its time goes on');

    await work();
    await visible(page.locator('[data-task="a"]')).toContainText('Succeeded');
    await visible(page.getByText('a: succeeded on attempt 1')).toBeVisible();
    assert.ok(requests.length > 0 && !requests.some((url) => url.includes('/events')));
    await work();
    await visible(page.locator('dd [data-status="SUCCEEDED"]')).toBeVisible();
    await visible(page.getByText('Run succeeded')).toBeVisible();
    const rows = page.locator('section[aria-labelledby="events"] tbody tr');
    await visible(rows).toHaveCount((await engine.events(run)).length);
    assert.equal(streams.length, 1, 'one stream was enough');
    assert.deepEqual(problems, []);
  });

  it('give their place back when the page is left', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.ok(run);
    const { page } = await open();
    const { streams } = watch(page);
    await signIn(page, await viewerOf(tenant));
    // One person may have five. If the console's server kept them open, the sixth would fail.
    for (let visit = 1; visit <= 8; visit += 1) {
      await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
      await opened(streams, visit);
      await page.goto(`${origin}/t/${tenant.id}/failed-tasks`);
      await visible(page.getByText('No failed tasks here')).toBeVisible();
    }
    assert.deepEqual(
      streams,
      Array.from({ length: 8 }, () => 200),
    );
  });

  it('are replaced by asking when there is no place for a stream', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.ok(run);
    const { page } = await open();
    const { streams } = watch(page);
    await signIn(page, await viewerOf(tenant));
    const cookie = (await page.context().cookies())
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ');
    const url = `http://127.0.0.1:${apiPort}/api/v1/tenants/${tenant.id}/runs/${run}/events/stream`;
    const others = new AbortController();
    const taken = await Promise.all(
      Array.from({ length: 5 }, () => fetch(url, { headers: { cookie }, signal: others.signal })),
    );
    assert.ok(taken.every(({ status }) => status === 200));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await opened(streams);
    await work();
    await visible(page.locator('dd [data-status="SUCCEEDED"]')).toBeVisible();
    assert.deepEqual(streams, [429]);
    assert.equal(await page.locator('.notice').count(), 0, 'the reader need not know');
    others.abort();
  });

  it('pause while nobody can see the page, and catch up afterwards', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [run] = await engine.runs(tenant, [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }]);
    assert.ok(run);
    const { page } = await open();
    const { requests, streams } = watch(page);
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/runs/${run}`);
    await opened(streams);
    // A headless browser never hides a page, so the page is told that it did.
    const hide = (hidden: boolean) =>
      page.evaluate(`
        Object.defineProperty(document, 'hidden', { value: ${hidden}, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      `);
    await hide(true);
    requests.splice(0);
    await work();
    await page.waitForTimeout(2_500); // Proves an absence.
    assert.deepEqual(requests, []);
    await visible(page.locator('[data-task="a"]')).toContainText('Waiting for a worker');
    await hide(false);
    await visible(page.locator('[data-task="a"]')).toContainText('Succeeded');
    await opened(streams, 2);
    await work();
    await visible(page.locator('dd [data-status="SUCCEEDED"]')).toBeVisible();
    const rows = page.locator('section[aria-labelledby="events"] tbody tr');
    await visible(rows).toHaveCount((await engine.events(run)).length);
  });
});

describe('workflows in the console', () => {
  const nodes = (...ids: string[]) =>
    ids.map((id) => ({ id, type: 'demo.extract', handlerVersion: 1 }));
  async function editorOf(tenant: TestTenant): Promise<string> {
    const name = `e-${randomUUID().slice(0, 8)}`;
    await engine.api.member(tenant.owner, tenant.id, name, 'editor');
    return name;
  }
  /** Creates a workflow through the API and returns its address in the API and in the console. */
  async function workflowOf(tenant: TestTenant, definition: object, publish = true) {
    const base = `/tenants/${tenant.id}/workflows`;
    const created = await tenant.owner.call('POST', base, { name: 'Flow', definition });
    const path = `${base}/${field(created.body, 'id')}`;
    if (publish) {
      const match = { 'if-match': '"1"' };
      const published = await tenant.owner.call('POST', `${path}/publish`, undefined, match);
      assert.equal(published.status, 201, JSON.stringify(published.body));
    }
    return { path, url: `${origin}${path.replace('/tenants/', '/t/')}` };
  }
  const draftOf = async (tenant: TestTenant, path: string) =>
    (await tenant.owner.call('GET', `${path}/draft`)).body as {
      revision: number;
      definition: Record<string, unknown>;
    };
  const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

  it('leads from an empty workflow to a finished run', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const { page, problems } = await open();
    await signIn(page, await editorOf(tenant));
    await page.getByRole('link', { name: 'Acme' }).click();
    await page.getByRole('link', { name: 'Workflows' }).click();
    await page.getByLabel('New workflow').fill('Invoices');
    await button(page, 'Create').click();
    await visible(page.getByRole('heading', { name: 'Invoices draft' })).toBeVisible();

    // Two branches that meet again.
    const type = page.getByLabel('New task');
    await type.selectOption({ label: 'demo.fetch v1' });
    await button(page, 'Add').click();
    await type.selectOption({ label: 'demo.extract v1' });
    await button(page, 'Add after fetch').click();
    await page.locator('[data-task="fetch"] button').click();
    await type.selectOption({ label: 'demo.classify v1' });
    await button(page, 'Add after fetch').click();
    await page.getByLabel('durationMs').fill('50');
    await type.selectOption({ label: 'demo.notify v1' });
    await button(page, 'Add after classify').click();
    await page.getByRole('checkbox', { name: 'extract' }).check();

    // A new name also reaches the tasks that come after it.
    await page.locator('[data-task="fetch"] button').click();
    await visible(page.getByRole('checkbox', { name: /^notify/ })).toBeDisabled();
    const name = page.getByLabel('Name', { exact: true });
    await name.fill('notify');
    await visible(page.getByText('Another task already has this name')).toBeVisible();
    await name.fill('download');
    await name.press('Enter');
    await visible(page.locator('[data-task="extract"]')).toContainText('after download');
    await page.getByLabel('Input that a run needs').fill(
      JSON.stringify({
        type: 'object',
        required: ['url'],
        properties: { url: { type: 'string', title: 'Address' }, depth: { type: 'integer' } },
      }),
    );
    await page.locator('[data-task="notify"] button').click();
    await capture(page, 'editor-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await capture(page, 'editor-dark');
    await page.setViewportSize({ width: 390, height: 800 });
    await capture(page, 'editor-narrow');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await button(page, 'Publish').click();
    await visible(page.getByText('This is version 1 now')).toBeVisible();

    await page.getByRole('link', { name: 'Start a run' }).click();
    await page.getByLabel('Address (required)').fill('https://example.test/');
    await page.getByLabel('depth').fill('2');
    await capture(page, 'start-light');
    await button(page, 'Start').click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    const run = page.url().slice(-36);
    const stored = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run}`);
    assert.deepEqual((stored.body as { input: unknown }).input, {
      url: 'https://example.test/',
      depth: 2,
    });
    const box = (id: string) => page.locator(`[data-task="${id}"]`);
    await visible(box('download')).toContainText('Waiting for a worker');
    await visible(box('notify')).toContainText('Waiting for other tasks');
    await launchWorker('worker');
    for (const id of ['download', 'extract', 'classify', 'notify']) {
      await expect(box(id)).toContainText('Succeeded', { timeout: 20_000 });
    }
    await capture(page, 'run-graph-light');
    await page.getByRole('link', { name: 'Show this version' }).click();
    await page.waitForURL(/\/workflows\/[0-9a-f-]{36}\?version=1$/);
    await visible(page.getByRole('heading', { name: 'Invoices v1' })).toBeVisible();
    await visible(page.getByRole('row', { name: /^notify/ })).toContainText('extract');
    await visible(page.getByText('v1, shown above')).toBeVisible();
    await capture(page, 'workflow-light');
    assert.deepEqual(problems, []);
  });

  it('never replaces the work of another editor without a choice', async () => {
    const tenant = await engine.tenant();
    const { path, url } = await workflowOf(tenant, { schemaVersion: 1, nodes: nodes('a') }, false);
    const theirs = async (revision: number, id: string) => {
      const match = { 'if-match': `"${revision}"` };
      const definition = { schemaVersion: 1, nodes: nodes(id) };
      const saved = await tenant.owner.call('PATCH', `${path}/draft`, { definition }, match);
      assert.equal(saved.status, 200);
    };
    const { page } = await open();
    await signIn(page, await editorOf(tenant));
    await page.goto(`${url}/edit`);
    const limit = page.getByLabel('Time limit of a run');
    await limit.fill('5000');
    await theirs(1, 'theirs');
    for (const action of ['Save', 'Check', 'Publish']) {
      await button(page, action).click();
      await visible(page.getByText('Someone else saved this draft first')).toBeVisible();
    }
    assert.partialDeepStrictEqual(await draftOf(tenant, path), {
      revision: 2,
      definition: { nodes: [{ id: 'theirs' }] },
    });
    await visible(limit).toHaveValue('5000');

    // The choice is about the draft that the person was told about, not about any later one.
    await theirs(2, 'later');
    await button(page, 'Keep mine, replace theirs').click();
    await visible(button(page, 'Keep mine, replace theirs')).toBeEnabled();
    assert.equal((await draftOf(tenant, path)).revision, 3);
    await button(page, 'Keep mine, replace theirs').click();
    await visible(page.getByText('Saved.', { exact: true })).toBeVisible();
    assert.partialDeepStrictEqual(await draftOf(tenant, path), {
      revision: 4,
      definition: { runTimeoutMs: 5_000, nodes: [{ id: 'a' }] },
    });

    await limit.fill('6000');
    await theirs(4, 'last');
    await button(page, 'Save').click();
    await button(page, 'Show theirs, drop mine').click();
    await visible(page.locator('[data-task="last"]')).toBeVisible();
    await visible(limit).toHaveValue('');
    assert.equal((await draftOf(tenant, path)).revision, 5);
  });

  it('knows its own save when only the answer was lost', async () => {
    const tenant = await engine.tenant();
    const { path, url } = await workflowOf(tenant, { schemaVersion: 1, nodes: nodes('a') }, false);
    const { page } = await open();
    await signIn(page, await editorOf(tenant));
    await page.goto(`${url}/edit`);
    await page.getByLabel('Time limit of a run').fill('5000');
    await page.route(
      '**/draft',
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await button(page, 'Save').click();
    await visible(page.getByText('Relay did not answer')).toBeVisible();
    await button(page, 'Save').click();
    await visible(page.getByText('Saved.', { exact: true })).toBeVisible();
    assert.equal((await draftOf(tenant, path)).revision, 2);
  });

  it('keeps what it does not know, and leads from a problem to its task', async () => {
    const tenant = await engine.tenant();
    const [a, b] = nodes('a', 'b');
    const definition = { schemaVersion: 1, future: { x: 1 }, nodes: [a, { ...b, note: 'n' }] };
    const { path, url } = await workflowOf(tenant, definition, false);
    const { page, problems } = await open();
    page.on('dialog', (dialog) => void dialog.dismiss());
    await signIn(page, await editorOf(tenant));
    await page.goto(`${url}/edit`);
    await page.locator('[data-task="b"] button').click();
    await page.getByLabel('Attempts', { exact: true }).fill('9');
    await button(page, 'Check').click();
    const list = page.getByRole('list', { name: 'Problems' });
    await visible(list).toContainText('future');
    assert.deepEqual((await draftOf(tenant, path)).definition, {
      ...definition,
      nodes: [a, { ...b, note: 'n', retry: { maxAttempts: 9 } }],
    });
    await page.locator('[data-task="a"] button').click();
    await list.getByRole('button', { name: 'b.retry.maxAttempts' }).click();
    await visible(page.getByRole('heading', { name: 'Task b' })).toBeVisible();
    await capture(page, 'problems-light');

    // Half-written JSON is not saved and not lost, also while another task is open.
    const input = page.getByLabel('Input (JSON)');
    await input.fill('{"half": ');
    await visible(button(page, 'Publish')).toBeDisabled();
    await page.locator('[data-task="a"] button').click();
    await visible(input).toHaveValue('');
    await visible(page.getByText('b.input: this is not valid JSON yet')).toBeVisible();
    await button(page, 'Remove this task').click();
    await visible(page.getByText('b.input: this is not valid JSON yet')).toBeVisible();
    await page.locator('[data-task="b"] button').click();
    await visible(input).toHaveValue('{"half": ');

    // Leaving asks first, and this person stays.
    await page.getByRole('link', { name: 'Published versions' }).click();
    await visible(input).toHaveValue('{"half": ');
    await input.fill('{"half": 1}');
    await button(page, 'Save').click();
    await visible(page.getByText('Saved.', { exact: true })).toBeVisible();
    assert.partialDeepStrictEqual((await draftOf(tenant, path)).definition, {
      nodes: [{ id: 'b', note: 'n', input: { half: 1 } }],
    });
    await page.getByRole('link', { name: 'Published versions' }).click();
    await visible(page.getByText('not published yet')).toBeVisible();
    assert.deepEqual(problems, []);
  });

  it('shows a draft of an unknown shape as JSON only', async () => {
    const tenant = await engine.tenant();
    const { path, url } = await workflowOf(tenant, { nodes: 'later' }, false);
    const { page } = await open();
    await signIn(page, await editorOf(tenant));
    await page.goto(`${url}/edit`);
    await visible(page.getByText('Only the JSON view')).toBeVisible();
    await visible(button(page, 'Edit in the form')).toBeDisabled();
    const text = page.getByLabel('Definition');
    await text.fill(JSON.stringify({ schemaVersion: 1, nodes: nodes('a') }));
    await button(page, 'Check').click();
    await visible(page.getByText('No problems found')).toBeVisible();
    assert.equal((await draftOf(tenant, path)).revision, 2);
  });

  it('starts one run, also when the first answer was lost', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const { url } = await workflowOf(tenant, {
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: { size: { type: 'integer', maximum: 5 } } },
      nodes: nodes('a'),
    });
    const { page } = await open();
    await signIn(page, await editorOf(tenant));
    await page.goto(`${url}/start`);
    await button(page, 'Write the input as JSON').click();
    const json = page.getByLabel('Input (JSON)');
    await json.fill('{"size": 9}');
    await button(page, 'Start').click();
    await visible(page.getByRole('list', { name: 'Problems' })).toContainText('size');
    await json.fill('{"size": 5}');
    await page.route(
      '**/runs',
      async (route) => {
        await route.fetch();
        await route.abort();
      },
      { times: 1 },
    );
    await button(page, 'Start').click();
    await visible(page.getByText('Relay did not confirm the start')).toBeVisible();
    await button(page, 'Start').click();
    await page.waitForURL(/\/runs\/[0-9a-f-]{36}$/);
    const runs = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs`);
    assert.equal((runs.body as { items: unknown[] }).items.length, 1);
  });

  it('shows earlier versions, and gives a viewer nothing to change', async () => {
    const tenant = await engine.tenant();
    const { path, url } = await workflowOf(tenant, { schemaVersion: 1, nodes: nodes('old') });
    for (let revision = 1; revision <= 10; revision += 1) {
      const definition = { schemaVersion: 1, nodes: nodes('old', `new-${revision}`) };
      const match = (value: number) => ({ 'if-match': `"${value}"` });
      await tenant.owner.call('PATCH', `${path}/draft`, { definition }, match(revision));
      const answer = await tenant.owner.call(
        'POST',
        `${path}/publish`,
        undefined,
        match(revision + 1),
      );
      assert.equal(answer.status, 201);
    }
    const { page, problems } = await open();
    await signIn(page, await viewerOf(tenant));
    await page.goto(`${origin}/t/${tenant.id}/workflows`);
    await visible(page.getByRole('row', { name: /Flow/ })).toContainText('v11');
    assert.equal(await button(page, 'Create').count(), 0);
    await page.getByRole('link', { name: 'Flow', exact: true }).click();
    await visible(page.locator('[data-task="new-10"]')).toBeVisible();
    await page.getByRole('link', { name: 'Older versions' }).click();
    await page.getByRole('link', { name: 'v1', exact: true }).click();
    await visible(page.getByRole('heading', { name: 'Flow v1' })).toBeVisible();
    await visible(page.locator('[data-task]')).toHaveCount(1);
    for (const name of ['Edit the draft', 'Start a run']) {
      assert.equal(await page.getByRole('link', { name }).count(), 0, name);
    }
    for (const place of ['edit', 'start']) {
      await page.goto(`${url}/${place}`);
      await visible(page.getByText('Your role lets you look')).toBeVisible();
      for (const name of ['Save', 'Publish', 'Start']) {
        assert.equal(await button(page, name).count(), 0, name);
      }
    }
    assert.deepEqual(problems, []);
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
