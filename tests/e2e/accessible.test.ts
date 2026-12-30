/// <reference lib="dom" />
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import { expect, type Locator, type Page } from '@playwright/test';
import { field, type Person } from '../support/api.ts';
import { auditPage } from '../support/audit-page.ts';
import { TestConsole, visible } from '../support/console.ts';
import type { TestEngine, TestTenant } from '../support/engine.ts';

let ui: TestConsole;
let engine: TestEngine;
let origin: string;

before(async () => {
  ui = await TestConsole.start();
  ({ engine, origin } = ui);
});
after(() => ui.stop());
afterEach(() => ui.reset());

const nameOf = async (person: Person): Promise<string> => {
  const { body } = await person.call('GET', '/me');
  return (body as { user: { displayName: string } }).user.displayName;
};
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** A workspace in which every page has something to show. Returns the paths of the pages. */
async function furnished(tenant: TestTenant): Promise<Record<string, string>> {
  await engine.hideOldWork();
  const [run] = await engine.runs(tenant, [
    { id: 'fetch-the-monthly-report-of-every-customer' },
    { id: 'broken' },
    { id: 'after', dependsOn: ['fetch-the-monthly-report-of-every-customer', 'broken'] },
  ]);
  const worker = randomUUID();
  for (const task of await engine.claim(worker)) {
    await engine[task.nodeId === 'broken' ? 'fail' : 'succeed'](worker, task);
  }
  await engine.runs(tenant, [{ id: 'only' }], 26);
  await engine.queue.report({
    workerId: worker,
    state: 'RUNNING',
    slots: 5,
    handlers: [{ type: 'demo.extract', version: 1 }],
  });
  const { owner, id } = tenant;
  const base = `/tenants/${id}`;
  const flows = await owner.call('GET', `${base}/workflows`);
  const flow = (flows.body as { items: { id: string }[] }).items[0]?.id ?? assert.fail();
  const values = { name: 'Nightly', workflowId: flow, cron: '0 3 * * *', timeZone: 'UTC' };
  const schedule = field((await owner.call('POST', `${base}/schedules`, values)).body, 'id');
  await engine.api.tokenFor(owner, id, ['run:read', 'run:write']);
  await ui.member(tenant, 'viewer');
  const limit = await owner.call('PUT', `${base}/limits/task-types/demo.fetch`, { maxActive: 3 });
  assert.ok(limit.status < 300, JSON.stringify(limit.body));
  const inside = {
    runs: 'runs',
    'a search': 'runs?status=FAILED',
    run: `runs/${run ?? ''}`,
    workflows: 'workflows',
    workflow: `workflows/${flow}`,
    editor: `workflows/${flow}/edit`,
    start: `workflows/${flow}/start`,
    schedules: 'schedules',
    schedule: `schedules/${schedule}`,
    'new schedule': 'schedules/new',
    'changed schedule': `schedules/${schedule}/edit`,
    'failed tasks': 'failed-tasks',
    workers: 'workers',
    limits: 'limits',
    audit: 'audit',
    access: 'access',
  };
  return {
    workspaces: '/',
    ...Object.fromEntries(Object.entries(inside).map(([name, path]) => [name, `/t/${id}/${path}`])),
    'no such page': '/nowhere',
  };
}

async function settled(page: Page): Promise<void> {
  await visible(page.locator('h1')).toBeVisible();
  await visible(page.getByText('Loading', { exact: true })).toHaveCount(0);
  // Drawn, measured, and drawn again.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
}

describe('every page', () => {
  const looks = {
    'in light colours': {},
    'in dark colours': { colorScheme: 'dark' },
    'on a small phone': { width: 320 },
  } as const;
  for (const [look, options] of Object.entries(looks)) {
    it(`can be read, reached and used ${look}`, async () => {
      const tenant = await engine.tenant();
      const paths = await furnished(tenant);
      const { page, problems } = await ui.open(options);
      const found: string[] = [];
      const titles = new Map<string, string>();
      const check = async (name: string) => {
        for (const problem of await page.evaluate(auditPage)) found.push(`${name}: ${problem}`);
        await ui.capture(page, `${name}-${look}`.replaceAll(' ', '-'));
      };
      await page.goto(`${origin}/sign-in`);
      await check('sign-in');
      await ui.signIn(page, await nameOf(tenant.owner));
      for (const [name, path] of Object.entries(paths)) {
        await page.goto(`${origin}${path}`);
        await settled(page);
        await check(name);
        const title = await page.title();
        const same = titles.get(title);
        if (same !== undefined && name !== 'a search') found.push(`${name}: title of ${same}`);
        titles.set(title, name);
      }
      await page.goto(`${origin}${paths['run'] ?? ''}`);
      await button(page, 'Run everything again').click();
      await visible(page.getByRole('dialog')).toBeVisible();
      await check('dialog');
      assert.deepEqual([...new Set(found)], []);
      assert.deepEqual(problems, []);
    });
  }
});

/** Presses Tab until the focus is there. Each stop on the way must be visible. */
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 60; presses += 1) {
    await page.keyboard.press('Tab');
    const stop = page.locator(':focus');
    if ((await stop.count()) === 0) continue; // The browser's own controls.
    const style = await stop.evaluate((element) => getComputedStyle(element).outlineStyle);
    assert.notEqual(style, 'none', `the focus cannot be seen: ${await stop.innerText()}`);
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  assert.fail(`the keyboard does not reach ${target.toString()}`);
}
const content = (page: Page) => page.locator('main');
const said = (page: Page) => page.locator('#announcer');

describe('without a mouse', () => {
  it('somebody builds, publishes and starts a workflow', async () => {
    const tenant = await engine.tenant();
    const { page, problems } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'editor'));
    await page.goto(`${origin}/t/${tenant.id}/workflows`);
    await visible(page.getByLabel('New workflow')).toBeVisible();
    await page.keyboard.press('Tab');
    await visible(page.getByRole('link', { name: 'Skip to the content' })).toBeFocused();
    await page.keyboard.press('Enter');
    await visible(content(page)).toBeFocused();
    await tabTo(page, page.getByLabel('New workflow'));
    await page.keyboard.type('Keys');
    await page.keyboard.press('Enter');
    await visible(page.getByRole('heading', { name: 'Keys draft' })).toBeVisible();

    await tabTo(page, button(page, 'Add'));
    await page.keyboard.press('Enter');
    // The new task opens, and the focus moves there.
    await visible(page.getByRole('group', { name: 'Task fetch' })).toBeFocused();
    await tabTo(page, page.getByLabel('Name', { exact: true }));
    // Back to the top of the page, as with any long page.
    await page.getByRole('heading', { name: 'Keys draft' }).evaluate((heading) => {
      heading.tabIndex = -1;
      heading.focus();
    });
    await tabTo(page, button(page, 'Publish'));
    await page.keyboard.press('Space');
    await tabTo(page, page.getByRole('link', { name: 'Start a run' }));
    await page.keyboard.press('Enter');
    await visible(page.getByRole('heading', { name: 'Start a run of Keys' })).toBeVisible();
    await visible(content(page)).toBeFocused();
    await tabTo(page, button(page, 'Start'));
    await page.keyboard.press('Enter');
    await visible(page.locator('dd [data-status="QUEUED"]')).toBeVisible();
    await visible(content(page)).toBeFocused();
    assert.deepEqual(problems, []);
  });

  it('a link leads to the content of the next page, and the first page starts at its top', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }]);
    const { page } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await settled(page);
    await visible(page.locator('body')).toBeFocused();
    await page.getByRole('link', { name: 'Test' }).press('Enter');
    await visible(page).toHaveTitle(/^Run [0-9a-f]{8} · Relay$/);
    await visible(content(page)).toBeFocused();
    await page.goBack();
    await visible(page).toHaveTitle('Runs · Relay');
    await visible(content(page)).toBeFocused();
  });

  it('a table that is wider than the screen can be scrolled', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }]);
    const { page } = await ui.open({ width: 320 });
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    const table = page.getByRole('region', { name: 'Runs' });
    await visible(table).toBeVisible();
    await tabTo(page, table);
    await page.keyboard.press('ArrowRight');
    await visible.poll(() => table.evaluate(({ scrollLeft }) => scrollLeft)).toBeGreaterThan(0);
    // Nobody has to step over a table that fits.
    await page.setViewportSize({ width: 1280, height: 900 });
    await visible(page.getByRole('table', { name: 'Runs' })).toBeVisible();
    await visible(table).toHaveCount(0);
  });

  it('a wide table can be reached as soon as it is there', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }]);
    const { page } = await ui.open({ width: 320 });
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    // As on a slow computer, where the browser reports sizes late.
    await page.addInitScript(() => {
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    });
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await settled(page);
    await visible(page.getByRole('region', { name: 'Runs' })).toBeVisible();
  });
});

describe('a screen reader', () => {
  it('is told the result of a search, once', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }], 3);
    const { page } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await settled(page);
    await visible(said(page)).toHaveText('');
    await said(page).evaluate((place) => {
      const heard: string[] = [];
      Object.assign(window, { heard });
      new MutationObserver(() => heard.push(place.textContent)).observe(place, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    });
    await page.getByLabel('Status').selectOption('Queued');
    await button(page, 'Search').click();
    await visible(said(page)).toHaveText('3 found.');
    // The list is read again every 5 seconds, which is not news.
    for (let times = 0; times < 2; times += 1) {
      await page.waitForResponse((answer) => answer.url().includes('/runs?status=QUEUED'));
    }
    await page.getByLabel('Status').selectOption('Failed');
    await button(page, 'Search').click();
    await visible(said(page)).toHaveText('No run matches.');
    const heard = await page.evaluate((): unknown => Reflect.get(window, 'heard'));
    assert.deepEqual(heard, ['3 found.', 'No run matches.']);
  });
});

describe('when something is wrong, the page says what', () => {
  const answerWith = (page: Page, status: number) =>
    page.route('**/failed-tasks?*', (route) =>
      route.fulfill({ status, contentType: 'application/problem+json', body: '{"title":"No"}' }),
    );

  it('without a connection, and goes on as soon as it is back', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }]);
    const { page } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await settled(page);
    await page.context().setOffline(true);
    await visible(page.locator('.notice')).toHaveText(
      'You are offline. Trying again when the connection is back. What you see may be out of date.',
    );
    await visible(said(page)).toContainText('You are offline.');
    await visible(page.locator('tbody tr')).toHaveCount(1);
    await page.context().setOffline(false);
    // The next try by the clock would be 10 seconds after the last one.
    await expect(page.locator('.notice')).toHaveCount(0, { timeout: 3_000 });
    await visible(said(page)).toHaveText('');
  });

  it('when Relay refuses, fails or is too busy', async () => {
    const tenant = await engine.tenant();
    const { page } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    const url = `${origin}/t/${tenant.id}/failed-tasks`;
    await page.goto(`${url}?cursor=nonsense`);
    await visible(page.locator('.notice')).toContainText('This page cannot be shown.');
    await answerWith(page, 429);
    await page.goto(url);
    await visible(page.locator('.notice')).toContainText('Too many requests. Trying again');
    await page.unroute('**/failed-tasks?*');
    await answerWith(page, 503);
    await page.goto(url);
    await visible(page.locator('.notice')).toContainText('Relay does not answer. Trying again.');
    // It really does try again, 10 seconds after the first failure.
    await page.unroute('**/failed-tasks?*');
    await expect(page.getByText('No failed tasks here.')).toBeVisible({ timeout: 20_000 });
    await visible(page.locator('.notice')).toHaveCount(0);
  });

  it('while it waits, and does not call that empty', async () => {
    const tenant = await engine.tenant();
    const { page } = await ui.open();
    await ui.signIn(page, await ui.member(tenant, 'viewer'));
    const held = Promise.withResolvers<true>();
    await page.route('**/failed-tasks?*', async (route) => {
      await held.promise;
      await route.continue();
    });
    await page.goto(`${origin}/t/${tenant.id}/failed-tasks`);
    await visible(page.getByText('Loading', { exact: true })).toBeVisible();
    assert.equal(await page.getByText('No failed tasks here.').count(), 0);
    held.resolve(true);
    await visible(page.getByText('No failed tasks here.')).toBeVisible();
    await visible(page.getByText('Loading', { exact: true })).toHaveCount(0);
  });

  it('about a page that does not exist', async () => {
    const tenant = await engine.tenant();
    const { page } = await ui.open();
    for (const path of ['/nowhere', '/t/1/runs', `/t/${tenant.id}/runs/1`]) {
      await page.goto(`${origin}${path}`);
      await visible(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await visible(page).toHaveTitle('Page not found · Relay');
    }
  });
});

describe('after signing in', () => {
  it('somebody sees the page that they wanted, and only once', async () => {
    const tenant = await engine.tenant();
    await engine.runs(tenant, [{ id: 'only' }]);
    const name = await ui.member(tenant, 'viewer');
    const { page } = await ui.open();
    const wanted = `${origin}/t/${tenant.id}/runs?status=QUEUED`;
    const signIn = async () => {
      await page.goto(wanted);
      await page.waitForURL(/\/sign-in\?next=/);
    };
    await signIn();
    await page.getByLabel('Name').fill(name);
    await button(page, 'Sign in with this name').click();
    await page.waitForURL(wanted);
    await visible(page.locator('tbody tr')).toHaveCount(1);

    // A real provider sends everybody to the first page.
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await signIn();
    await page.route('**/auth/login', async (route) => {
      await page.context().addCookies(cookies);
      await route.fulfill({ status: 303, headers: { location: '/' } });
    });
    await page.getByRole('link', { name: 'Sign in' }).click();
    await page.waitForURL(wanted);
    await visible(page.locator('tbody tr')).toHaveCount(1);
    await page.goto(`${origin}/`);
    await visible(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible();
  });

  it('nobody is led to another website', async () => {
    const tenant = await engine.tenant();
    const name = await ui.member(tenant, 'viewer');
    const { page } = await ui.open();
    for (const next of ['https://example.test/', '//example.test/t/', '/t/../..//example.test']) {
      await page.goto(`${origin}/sign-in?next=${encodeURIComponent(next)}`);
      await page.getByLabel('Name').fill(name);
      await button(page, 'Sign in with this name').click();
      await page.waitForURL(`${origin}/`);
    }
  });
});
