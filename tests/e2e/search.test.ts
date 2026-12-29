import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, describe, it } from 'node:test';
import type { Page } from '@playwright/test';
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

const rows = (page: Page) => page.locator('tbody tr');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function signedIn(tenant: TestTenant, options: Parameters<TestConsole['open']>[0] = {}) {
  const opened = await ui.open(options);
  await ui.signIn(opened.page, await ui.member(tenant, 'viewer'));
  return opened;
}
const moveTo = (runs: readonly string[], time: string) =>
  engine.api.database.admin(
    'UPDATE relay.workflow_runs SET created_at = $2::timestamptz WHERE id = ANY ($1)',
    [runs, time],
  );
async function workflowOf(run: string): Promise<string> {
  const found = await engine.api.database.admin(
    'SELECT workflow_id FROM relay.workflow_runs WHERE id = $1',
    [run],
  );
  return String(found.rows[0]?.['workflow_id']);
}

describe('the search for runs in the console', () => {
  it('finds runs, and its address can be shared', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    const [failed] = await engine.runs(tenant, [{ id: 'a' }]);
    const waiting = await engine.runs(tenant, [{ id: 'a' }], 2);
    assert.ok(failed && waiting[0]);
    const worker = randomUUID();
    const [task] = await engine.claim(worker, 1);
    assert.ok(task?.runId === failed);
    await engine.fail(worker, task);

    const { page, problems } = await signedIn(tenant);
    const list = `${origin}/t/${tenant.id}/runs`;
    await page.goto(list);
    await visible(rows(page)).toHaveCount(3);
    await page.getByLabel('Status').selectOption('Failed');
    await button(page, 'Search').click();
    await page.waitForURL(`${list}?status=FAILED`);
    await visible(rows(page)).toHaveCount(1);
    await visible(rows(page)).toContainText(failed.slice(-8));
    // Whoever uses a keyboard can go on from where they were.
    await visible(button(page, 'Search')).toBeFocused();
    await ui.capture(page, 'search');

    const workflow = await workflowOf(waiting[0]);
    await page.getByLabel('Workflow').selectOption(workflow);
    await button(page, 'Search').click();
    await visible(page.locator('main').getByText('No run matches.')).toBeVisible();
    await page.getByLabel('Status').selectOption('Not finished');
    await button(page, 'Search').click();
    await visible(rows(page)).toHaveCount(2);

    // Somebody else opens the same address.
    const other = await signedIn(tenant);
    await other.page.goto(page.url());
    await visible(rows(other.page)).toHaveCount(2);
    await visible(other.page.getByLabel('Status')).toHaveValue('OPEN');
    await visible(other.page.getByLabel('Workflow')).toHaveValue(workflow);

    // The Back button also changes the form.
    await page.goBack();
    await visible(page.locator('main').getByText('No run matches.')).toBeVisible();
    await visible(page.getByLabel('Status')).toHaveValue('FAILED');
    await page.getByRole('link', { name: 'All runs' }).click();
    await visible(rows(page)).toHaveCount(3);
    await visible(page.getByLabel('Status')).toHaveValue('');
    await visible(page.getByLabel('Workflow')).toHaveValue('');

    await page.goto(`${origin}/t/${tenant.id}/workflows/${workflow}`);
    await page.getByRole('link', { name: 'Runs of this workflow' }).click();
    await visible(rows(page)).toHaveCount(2);
    assert.deepEqual([...problems, ...other.problems], []);
  });

  it('takes days as they are typed, and keeps the search on every page', async () => {
    const tenant = await engine.tenant();
    const inside = await engine.runs(tenant, [{ id: 'a' }], 30);
    const [outside] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.ok(outside);
    await moveTo(inside, '2026-03-03T12:00:00Z');
    await moveTo([outside], '2026-03-05T12:00:00Z');
    const { page } = await signedIn(tenant);
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await visible(rows(page)).toHaveCount(25);
    // Key by key, so the year is 0002 for a moment. The same in every order of day and month.
    for (const label of ['Accepted from', 'Accepted until']) {
      await page.getByLabel(label).click({ position: { x: 14, y: 14 } });
      await page.keyboard.type('03032026');
      await visible(page.getByLabel(label)).toHaveValue('2026-03-03');
    }
    await button(page, 'Search').click();
    await page.waitForURL(/from=2026-03-03&to=2026-03-03/);
    await visible(rows(page)).toHaveCount(25);
    await page.getByRole('link', { name: 'Older runs' }).click();
    await visible(rows(page)).toHaveCount(5);
    assert.ok(!(await rows(page).allInnerTexts()).join().includes(outside.slice(-8)));
    await visible(page.getByLabel('Accepted from')).toHaveValue('2026-03-03');
    // A new search begins at its first page.
    await page.getByLabel('Accepted until').fill('2026-03-05');
    await button(page, 'Search').click();
    await visible(rows(page)).toHaveCount(25);
    await visible(rows(page).first()).toContainText(outside.slice(-8));
    // The end before the start is refused by the form.
    await page.getByLabel('Accepted until').fill('2026-03-01');
    const before = page.url();
    await button(page, 'Search').click();
    await visible(page.locator('input[type="date"]:invalid')).toHaveCount(1);
    assert.equal(page.url(), before);
  });

  it('opens a run by its ID', async () => {
    const tenant = await engine.tenant();
    const [run] = await engine.runs(tenant, [{ id: 'a' }]);
    assert.ok(run);
    const { page } = await signedIn(tenant);
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    const id = page.getByLabel('Run ID');
    await id.fill(run.slice(-8));
    await button(page, 'Open').click();
    await visible(page.getByText('This is not the full ID of a run.')).toBeVisible();
    await id.fill(` ${run.toUpperCase()} `);
    await button(page, 'Open').click();
    await page.waitForURL(`${origin}/t/${tenant.id}/runs/${run}`);
    await visible(page.locator('dd [data-status="QUEUED"]')).toBeVisible();
  });
});

describe('the workers in the console', () => {
  it('are shown while they run, when they stop, and when they are silent', async () => {
    const tenant = await engine.tenant();
    await engine.hideOldWork();
    await engine.api.database.admin('DELETE FROM relay.worker_instances');
    await engine.runs(tenant, [{ id: 'a' }]);
    const { page, problems } = await signedIn(tenant);
    await page.goto(`${origin}/t/${tenant.id}/runs`);
    await page.getByRole('link', { name: 'Workers' }).click();
    const types = page.getByRole('region', { name: 'Tasks of this workspace' });
    const list = page.getByRole('region', { name: 'Workers of the last hour' });
    await visible(list).toContainText('No worker has reported');
    await visible(types.locator('tbody tr')).toContainText('demo.extract');
    await visible(types.locator('[data-status="NO_WORKER"]')).toBeVisible();
    await ui.capture(page, 'workers-none');

    const stopping = await ui.launch('worker');
    await visible(list.locator('[data-status="RUNNING"]')).toHaveCount(1);
    await visible(types).toContainText('No task runs or waits');
    const killed = await ui.launch('worker');
    await visible(list.locator('[data-status="RUNNING"]')).toHaveCount(2);
    stopping.child.kill('SIGTERM');
    await stopping.exited;
    await visible(list.locator('[data-status="STOPPED"]')).toHaveCount(1);

    killed.child.kill('SIGKILL');
    await killed.exited;
    // Instead of waiting for half a minute.
    await engine.api.database.admin(
      `UPDATE relay.worker_instances SET last_seen_at = last_seen_at - interval '30 seconds'`,
    );
    await visible(list.locator('[data-status="SILENT"]')).toHaveCount(1);
    await visible(list.locator('[data-status="STOPPED"]')).toHaveCount(1);
    await visible(list.locator('[data-status="RUNNING"]')).toHaveCount(0);
    await ui.capture(page, 'workers');
    assert.deepEqual(problems, []);
  });
});
