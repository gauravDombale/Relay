import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import type { Page } from '@playwright/test';
import { field } from '../support/api.ts';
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

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const dialog = (page: Page) => page.getByRole('dialog');
const confirm = (page: Page, name: string) =>
  dialog(page).getByRole('button', { name, exact: true }).click();
const status = (page: Page, name: string) => page.locator(`dd [data-status="${name}"]`);

/** The API does its work, but the browser never hears of it. */
const loseAnswer = (page: Page, url: string | RegExp, method: string) => {
  let lost = false;
  return page.route(url, async (route) => {
    if (lost || route.request().method() !== method) return route.fallback();
    lost = true;
    await route.fetch();
    return route.abort();
  });
};

async function signedIn(tenant: TestTenant, role: 'viewer' | 'editor' | 'admin') {
  const name = await ui.member(tenant, role);
  const opened = await ui.open();
  await ui.signIn(opened.page, name);
  return { ...opened, name };
}

describe('the controls of a run', () => {
  it('pause, resume and cancel it, and only after a second thought', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'only' }]);
    assert.ok(run);
    const { page, problems } = await signedIn(tenant, 'editor');
    const url = `${origin}/t/${tenant.id}/runs/${run}`;
    await page.goto(url);
    await button(page, 'Pause').click();
    await visible(status(page, 'PAUSED')).toBeVisible();
    await button(page, 'Resume').click();
    await visible(status(page, 'QUEUED')).toBeVisible();

    await loseAnswer(page, '**/pause', 'POST');
    await button(page, 'Pause').click();
    await visible(page.getByText('Relay did not confirm this')).toBeVisible();
    await visible(status(page, 'PAUSED')).toBeVisible();

    await button(page, 'Cancel the run').click();
    await visible(dialog(page)).toContainText('cannot go on');
    await ui.capture(page, 'cancel-dialog');
    await page.keyboard.press('Escape');
    await visible(dialog(page)).toHaveCount(0);
    await visible(button(page, 'Cancel the run')).toBeFocused();
    await button(page, 'Cancel the run').click();
    await confirm(page, 'Back');
    await visible(button(page, 'Cancel the run')).toBeFocused();
    assert.equal(await engine.runStatus(run), 'PAUSED');

    await button(page, 'Cancel the run').click();
    await dialog(page).getByLabel('Reason (optional)').fill('Wrong <b>input</b>');
    await confirm(page, 'Cancel the run');
    await visible(status(page, 'CANCELLED')).toBeVisible();
    await visible(page.getByText('Wrong <b>input</b>')).toBeVisible();
    await visible(button(page, 'Continue in a new run')).toBeVisible();
    assert.equal(await button(page, 'Pause').count(), 0);
    assert.deepEqual(problems, []);

    const viewer = await signedIn(tenant, 'viewer');
    await viewer.page.goto(url);
    await visible(status(viewer.page, 'CANCELLED')).toBeVisible();
    assert.equal(await button(viewer.page, 'Run everything again').count(), 0);
  });

  it('run it again once, and only after an admin has checked its effects', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [source] = await engine.runs(tenant, [
      { id: 'kept' },
      { id: 'pay', type: 'demo.charge', dependsOn: ['kept'] },
    ]);
    assert.ok(source);
    const worker = randomUUID();
    for (const end of ['succeed', 'fail'] as const) {
      const [task] = await engine.claim(worker, 1);
      assert.ok(task);
      await engine[end](worker, task);
    }
    const url = `${origin}/t/${tenant.id}/runs/${source}`;
    const reruns = () =>
      engine.api.database.admin('SELECT id FROM relay.workflow_runs WHERE rerun_of = $1', [source]);

    const editor = await signedIn(tenant, 'editor');
    await editor.page.goto(url);
    await button(editor.page, 'Continue in a new run').click();
    await confirm(editor.page, 'Start the new run');
    const effects = (page: Page) => page.getByRole('group', { name: 'Check these effects first' });
    await visible(effects(editor.page)).toContainText('An admin or an owner must do this');
    await visible(effects(editor.page)).toContainText('pay');
    await visible(button(editor.page, 'Start the new run')).toBeDisabled();

    const { page, name, problems } = await signedIn(tenant, 'admin');
    await page.goto(url);
    await button(page, 'Continue in a new run').click();
    await confirm(page, 'Start the new run');
    await visible(page.getByLabel(/I checked pay/)).toBeVisible();
    // Not only because the request is still running.
    await visible(button(page, 'Back')).toBeEnabled();
    await visible(button(page, 'Start the new run')).toBeDisabled();
    await ui.capture(page, 'rerun-dialog');
    assert.equal((await reruns()).rows.length, 0);
    await page.getByLabel(/I checked pay/).check();
    await loseAnswer(page, '**/rerun', 'POST');
    await confirm(page, 'Start the new run');
    await visible(dialog(page)).toContainText('cannot start twice');
    // Also when the dialog is closed in between.
    await confirm(page, 'Back');
    await button(page, 'Continue in a new run').click();
    await page.getByLabel(/I checked pay/).check();
    await confirm(page, 'Start the new run');
    await page.waitForURL(
      (address) => /runs\/[0-9a-f-]{36}$/.test(address.pathname) && !address.href.endsWith(source),
    );
    await visible(page.locator('[data-node="kept"]')).toContainText('Kept from the earlier run');
    const { rows } = await reruns();
    assert.equal(rows.length, 1);

    await page.getByRole('link', { name: 'Audit log' }).click();
    const entry = page.getByRole('row', { name: /Run again/ });
    await visible(entry).toContainText(name);
    await visible(entry).toContainText('acknowledged: ["pay"]');
    await ui.capture(page, 'audit');
    await entry.getByRole('link').click();
    await page.waitForURL(`${origin}/t/${tenant.id}/runs/${String(rows[0]?.['id'])}`);
    assert.deepEqual(problems, []);
  });
});

describe('schedules in the console', () => {
  /** Publishes a workflow and returns its ID. */
  async function workflowOf(tenant: TestTenant): Promise<string> {
    const base = `/tenants/${tenant.id}/workflows`;
    const definition = {
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: { size: { type: 'integer', maximum: 5 } } },
      nodes: [{ id: 'a', type: 'demo.extract', handlerVersion: 1 }],
    };
    const created = await tenant.owner.call('POST', base, { name: 'Flow', definition });
    const id = field(created.body, 'id');
    const match = { 'if-match': '"1"' };
    const published = await tenant.owner.call('POST', `${base}/${id}/publish`, undefined, match);
    assert.equal(published.status, 201, JSON.stringify(published.body));
    return id;
  }

  it('are created, start runs, and are disabled and deleted', async () => {
    const tenant = await engine.tenant();
    const workflow = await workflowOf(tenant);
    const { page, problems } = await signedIn(tenant, 'admin');
    await page.goto(`${origin}/t/${tenant.id}/workflows/${workflow}`);
    await page.getByRole('link', { name: 'Schedule it' }).click();
    await visible(page.getByLabel('Workflow', { exact: true })).toHaveValue(workflow);
    await page.getByLabel('Name', { exact: true }).fill('Every minute');
    await page.getByLabel('Times', { exact: true }).fill('99 * * * *');
    await page.getByLabel('Time zone').fill('Asia/Tokyo');
    await page.getByLabel('size').fill('3');
    await button(page, 'Create the schedule').click();
    await visible(page.getByRole('list', { name: 'Problems' })).toContainText('Times');
    await ui.capture(page, 'schedule-form');
    await page.getByLabel('Times', { exact: true }).fill('* * * * *');
    await button(page, 'Create the schedule').click();
    await visible(page.getByRole('heading', { name: 'Every minute' })).toBeVisible();
    await visible(page.locator('.facts')).toContainText('in Asia/Tokyo');
    await visible(page.getByText('No time of this schedule has come yet')).toBeVisible();

    // Due now, instead of waiting for the next minute.
    await engine.api.database.admin(
      `UPDATE relay.workflow_schedules SET next_fire_at = date_trunc('minute', clock_timestamp())
       WHERE tenant_id = $1`,
      [tenant.id],
    );
    await ui.launch('scheduler');
    const fired = page.getByRole('row', { name: /Started a run/ });
    await visible(fired).toHaveCount(1);
    await ui.capture(page, 'schedule');
    await button(page, 'Disable').click();
    await visible(page.locator('.facts')).toContainText('Disabled');
    await button(page, 'Enable').click();
    await visible(page.locator('.facts')).not.toContainText('Disabled');
    await fired.getByRole('link').click();
    await visible(page.getByRole('heading', { name: 'Flow v1' })).toBeVisible();
    const [run] = (
      (await tenant.owner.call('GET', `/tenants/${tenant.id}/runs`)).body as {
        items: { id: string }[];
      }
    ).items;
    assert.ok(run);
    const stored = await tenant.owner.call('GET', `/tenants/${tenant.id}/runs/${run.id}`);
    assert.partialDeepStrictEqual(stored.body, { input: { size: 3 } });

    await page.getByRole('link', { name: 'Schedules' }).click();
    await page.getByRole('link', { name: 'Every minute' }).click();
    await button(page, 'Delete').click();
    await loseAnswer(page, '**/schedules/*', 'DELETE');
    await confirm(page, 'Delete the schedule');
    await visible(dialog(page)).toContainText('did not confirm');
    await confirm(page, 'Back');
    await page.goto(`${origin}/t/${tenant.id}/schedules`);
    await visible(page.getByText('No schedules here')).toBeVisible();
    assert.deepEqual(problems, []);
  });

  it('are never overwritten without a choice, and know their own changes', async () => {
    const tenant = await engine.tenant();
    const base = `/tenants/${tenant.id}/schedules`;
    const values = { workflowId: await workflowOf(tenant), timeZone: 'UTC' };
    const first = { ...values, name: 'Yearly', cron: '0 0 1 1 *' };
    const made = await tenant.owner.call('POST', base, first);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const path = `${base}/${field(made.body, 'id')}`;
    const stored = async () =>
      (await tenant.owner.call('GET', path)).body as {
        name: string;
        cron: string;
        revision: number;
      };
    const change = async (body: object) => {
      const match = { 'if-match': `"${(await stored()).revision}"` };
      assert.equal((await tenant.owner.call('PUT', path, body, match)).status, 200);
    };
    const { page, problems } = await signedIn(tenant, 'admin');
    const url = `${origin}${path.replace('/tenants/', '/t/')}`;
    const times = page.getByLabel('Times', { exact: true });
    await page.goto(`${url}/edit`);
    await visible(times).toHaveValue('0 0 1 1 *');
    await change({ ...first, cron: '0 0 2 2 *' });
    await times.fill('0 0 3 3 *');
    await button(page, 'Save').click();
    const conflict = page.getByText('Someone else has changed this schedule');
    await visible(conflict).toBeVisible();
    assert.equal((await stored()).cron, '0 0 2 2 *');
    await button(page, 'Take theirs, and drop mine').click();
    await visible(times).toHaveValue('0 0 2 2 *');
    await times.fill('0 0 6 6 *');
    await button(page, 'Save').click();
    await page.waitForURL(url);
    assert.equal((await stored()).cron, '0 0 6 6 *');

    await page.getByRole('link', { name: 'Change' }).click();
    await visible(times).toHaveValue('0 0 6 6 *');
    await change({ ...first, cron: '0 0 4 4 *' });
    await times.fill('0 0 5 5 *');
    await button(page, 'Save').click();
    await visible(conflict).toBeVisible();
    await loseAnswer(page, '**/schedules/*', 'PUT');
    await button(page, 'Save mine over theirs').click();
    await visible(page.getByText('Relay did not confirm this')).toBeVisible();
    assert.equal((await stored()).cron, '0 0 5 5 *');
    // The first attempt was stored, so this one meets its own change, not somebody else's.
    await button(page, 'Save').click();
    await page.waitForURL(url);
    await visible(page.locator('.facts')).toContainText('0 0 5 5 *');

    const viewer = await signedIn(tenant, 'viewer');
    await viewer.page.goto(url);
    await visible(viewer.page.getByRole('heading', { name: 'Yearly' })).toBeVisible();
    for (const name of ['Disable', 'Delete']) {
      assert.equal(await button(viewer.page, name).count(), 0, name);
    }
    await viewer.page.goto(`${url}/edit`);
    await visible(viewer.page.getByText('but not change them')).toBeVisible();
    assert.deepEqual(problems, []);
  });
});

describe('the access to a workspace', () => {
  it('begins with a new workspace, is shared by ID, and can be left', async () => {
    const suffix = randomUUID().slice(0, 8);
    const [founder, guest] = [`founder-${suffix}`, `guest-${suffix}`];
    const { page, problems } = await ui.open();
    await ui.signIn(page, founder);
    await page.getByLabel('New workspace').fill('Laboratory');
    await loseAnswer(page, '**/api/v1/tenants', 'POST');
    await button(page, 'Create').click();
    await visible(page.getByText('Look at the list above')).toBeVisible();
    await visible(page.getByRole('link', { name: 'Laboratory' })).toBeVisible();
    await page.getByLabel('New workspace').fill('Second laboratory');
    await button(page, 'Create').click();
    await visible(page.getByRole('heading', { name: 'Workflows' })).toBeVisible();
    await page.getByRole('link', { name: 'Access' }).click();
    await visible(page.getByRole('row', { name: new RegExp(founder) })).toContainText('owner');

    const other = await ui.open();
    await ui.signIn(other.page, guest);
    const id = await other.page.locator('.copyable code').innerText();
    const add = async (userId: string) => {
      await page.getByLabel('User ID').fill(userId);
      await button(page, 'Add').click();
    };
    await add('guest');
    await visible(page.getByText('This is not a user ID')).toBeVisible();
    await add(randomUUID());
    await visible(page.getByText('Nobody with this ID has signed in')).toBeVisible();
    await add(` ${id.toUpperCase()} `);
    const row = page.getByRole('row', { name: new RegExp(guest) });
    await visible(row).toContainText('viewer');
    await add(id);
    await visible(page.getByText(`${guest} is a member already`)).toBeVisible();
    await ui.capture(page, 'access');

    await other.page.reload();
    await other.page.getByRole('link', { name: 'Second laboratory' }).click();
    await visible(other.page.getByRole('heading', { name: 'Runs' })).toBeVisible();
    const refused: string[] = [];
    other.page.on('response', (response) => {
      if (response.status() === 403) refused.push(response.url());
    });
    for (const [name, words] of [
      ['access', 'Only owners'],
      ['audit', 'Only admins and owners'],
    ] as const) {
      assert.equal(await other.page.locator(`nav a[href$="/${name}"]`).count(), 0);
      await other.page.goto(other.page.url().replace(/[a-z]+$/, name));
      await visible(other.page.getByText(words)).toBeVisible();
    }
    // The console knows the role, so it does not fill the audit log with refused requests.
    assert.deepEqual(refused, []);

    await button(page, `Change role of ${founder}`).click();
    await dialog(page).getByLabel('Role').selectOption('viewer');
    await confirm(page, 'Change the role');
    await visible(dialog(page)).toContainText('must keep at least one owner');
    await confirm(page, 'Back');
    await button(page, `Change role of ${guest}`).click();
    await dialog(page).getByLabel('Role').selectOption('owner');
    await confirm(page, 'Change the role');
    await visible(row).toContainText('owner');
    await button(page, `Remove ${founder}`).click();
    await confirm(page, 'Leave the workspace');
    await visible(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible();
    await visible(page.getByRole('link', { name: /laboratory/i })).toHaveCount(1);
    assert.deepEqual([...problems, ...other.problems], []);
  });

  it('is given to programs with a secret that is shown once', async () => {
    const tenant = await engine.tenant();
    const { page, problems } = await ui.open();
    const profile = (await tenant.owner.call('GET', '/me')).body as {
      user: { displayName: string };
    };
    await ui.signIn(page, profile.user.displayName);
    await page.goto(`${origin}/t/${tenant.id}/access`);
    const tokens = page.locator('section[aria-labelledby="tokens"]');
    await tokens.getByLabel('Name').fill('nightly');
    await visible(button(page, 'Create the token')).toBeDisabled();
    await tokens.getByLabel('Read runs and schedules').check();
    await button(page, 'Create the token').click();
    await visible(page.getByText('Copy it now')).toBeVisible();
    const secret = await tokens.locator('.copyable code').innerText();
    assert.match(secret, /^rly_/);
    const ask = async (path: string) => {
      const headers = { authorization: `Bearer ${secret}` };
      const answer = await fetch(`${ui.apiOrigin}/api/v1/tenants/${tenant.id}/${path}`, {
        headers,
      });
      return answer.status;
    };
    assert.deepEqual([await ask('runs'), await ask('workflows')], [200, 403]);
    // A link would throw the secret away, so the page asks first. Playwright says no.
    await page.getByRole('link', { name: 'Runs' }).click();
    await visible(page.getByText('Copy it now')).toBeVisible();
    await button(page, 'I have stored it').click();
    const row = page.getByRole('row', { name: /nightly/ });
    await visible(row).toContainText('Works until');
    const left = await page.evaluate(
      'document.documentElement.outerHTML + JSON.stringify([{ ...localStorage }, { ...sessionStorage }])',
    );
    assert.equal(String(left).includes(secret), false);
    await ui.capture(page, 'tokens');

    await button(page, 'Revoke nightly').click();
    await confirm(page, 'Revoke the token');
    await visible(row).toContainText('Revoked');
    assert.equal(await ask('runs'), 401);

    await tokens.getByLabel('Name').fill('lost');
    await tokens.getByLabel('Read workflows').check();
    await loseAnswer(page, '**/api-tokens', 'POST');
    await button(page, 'Create the token').click();
    await visible(page.getByText('its secret is lost')).toBeVisible();
    await loseAnswer(page, '**/api-tokens/*', 'DELETE');
    await button(page, 'Revoke lost').click();
    await confirm(page, 'Revoke the token');
    await visible(dialog(page)).toContainText('did not confirm');
    await confirm(page, 'Back');
    await visible(page.getByRole('row', { name: /lost/ })).toContainText('Revoked');
    assert.deepEqual(problems, []);
  });

  it('has limits that everyone sees and only owners change', async () => {
    const tenant = await engine.tenant({ max_open_runs: 1 });
    await engine.runs(tenant, [{ id: 'only' }]);
    const { user } = (await tenant.owner.call('GET', '/me')).body as {
      user: { displayName: string };
    };
    const { page, problems } = await ui.open();
    await ui.signIn(page, user.displayName);
    await page.goto(`${origin}/t/${tenant.id}/limits`);
    await visible(page.getByRole('row', { name: /Open runs/ })).toContainText(
      'refuses new runs now',
    );
    await page.getByLabel('Task type', { exact: true }).selectOption('demo.extract');
    await page.getByLabel('Tasks at the same time').fill('2');
    await button(page, 'Set the limit').click();
    const row = page.getByRole('row', { name: /demo\.extract/ });
    await visible(row).toContainText('2');
    await ui.capture(page, 'limits');

    const viewer = await signedIn(tenant, 'viewer');
    await viewer.page.goto(`${origin}/t/${tenant.id}/limits`);
    await visible(viewer.page.getByRole('row', { name: /demo\.extract/ })).toBeVisible();
    assert.equal(await viewer.page.getByRole('button', { name: /limit/ }).count(), 0);

    await button(page, 'Remove the limit of demo.extract').click();
    await confirm(page, 'Remove the limit');
    await visible(page.getByText('No task type has its own limit')).toBeVisible();
    assert.deepEqual(problems, []);
  });
});
