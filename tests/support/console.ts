import { randomUUID } from 'node:crypto';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { TestEngine, waitFor, type TestTenant } from './engine.ts';
import {
  environment,
  freePort,
  startConsole,
  startProcess,
  type RunningProcess,
  type Service,
} from './processes.ts';

export const visible = expect.configure({ timeout: 10_000 });
const screenshots = process.env['E2E_SCREENSHOTS'];

async function launch(
  engine: TestEngine,
  service: Service,
  port: number,
  settings: Record<string, string> = {},
): Promise<RunningProcess> {
  const started = startProcess(service, {
    ...environment(engine.api.database, service, port),
    WORKER_LEASE_MS: '3000',
    WORKER_HEARTBEAT_MS: '1000',
    SCHEDULER_SWEEP_MS: '200',
    SCHEDULER_RECONCILE_MS: '500',
    ...settings,
  });
  await waitFor(`the ${service} to start`, () =>
    Promise.resolve(started.output().includes('service started') || undefined),
  );
  return started;
}

/** A real browser, the built console, and the real API, scheduler and workers. */
export class TestConsole {
  readonly engine: TestEngine;
  /** Where the browser finds the console. */
  readonly origin: string;
  /** Where programs find the API without the console. */
  readonly apiOrigin: string;
  readonly #browser: Browser;
  readonly #web: RunningProcess;
  readonly #startApi: () => Promise<RunningProcess>;
  #api: RunningProcess;
  #workers: RunningProcess[] = [];

  private constructor(parts: {
    engine: TestEngine;
    origin: string;
    apiOrigin: string;
    browser: Browser;
    web: RunningProcess;
    api: RunningProcess;
    startApi: () => Promise<RunningProcess>;
  }) {
    this.engine = parts.engine;
    this.origin = parts.origin;
    this.apiOrigin = parts.apiOrigin;
    this.#browser = parts.browser;
    this.#web = parts.web;
    this.#api = parts.api;
    this.#startApi = parts.startApi;
  }

  static async start(): Promise<TestConsole> {
    const engine = await TestEngine.start();
    const apiPort = await freePort();
    const webPort = await freePort();
    const origin = `http://127.0.0.1:${webPort}`;
    const apiOrigin = `http://127.0.0.1:${apiPort}`;
    const settings = {
      PUBLIC_ORIGIN: origin,
      DEV_LOGIN: 'enabled',
      TRUSTED_PROXIES: '127.0.0.1',
      // All test people sign in from one address, faster than people do.
      SIGN_INS_PER_MINUTE: '600',
    };
    const startApi = () => launch(engine, 'api', apiPort, settings);
    const api = await startApi();
    const web = startConsole(webPort, apiOrigin);
    await waitFor('the console to start', () =>
      fetch(`${origin}/health/live`).then(
        ({ ok }) => ok || undefined,
        () => undefined,
      ),
    );
    const browser = await chromium.launch();
    return new TestConsole({ engine, origin, apiOrigin, browser, web, api, startApi });
  }

  async stop(): Promise<void> {
    await this.#browser.close();
    for (const { child } of [this.#api, this.#web]) child.kill('SIGKILL');
    await Promise.all([this.#api.exited, this.#web.exited]);
    await this.engine.stop();
  }

  /** Ends what one test started. */
  async reset(): Promise<void> {
    for (const { child } of this.#workers) child.kill('SIGKILL');
    await Promise.all(this.#workers.map(({ exited }) => exited));
    this.#workers = [];
    for (const context of this.#browser.contexts()) await context.close();
  }

  async launch(service: 'worker' | 'scheduler'): Promise<RunningProcess> {
    const started = await launch(this.engine, service, await freePort());
    this.#workers.push(started);
    return started;
  }

  async killApi(): Promise<void> {
    this.#api.child.kill('SIGKILL');
    await this.#api.exited;
  }

  async restartApi(): Promise<void> {
    this.#api = await this.#startApi();
  }

  /** A new browser profile. Reports everything the content security policy blocked. */
  async open(options: { colorScheme?: 'dark'; width?: number } = {}) {
    const { width = 1280, colorScheme = 'light' } = options;
    const context = await this.#browser.newContext({
      colorScheme,
      viewport: { width, height: 900 },
    });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on('console', (message) => {
      if (/content security policy/i.test(message.text())) problems.push(message.text());
    });
    page.on('pageerror', (error) => problems.push(error.message));
    return { page, problems };
  }

  async signIn(page: Page, name: string): Promise<void> {
    await page.goto(`${this.origin}/`);
    await page.waitForURL(`${this.origin}/sign-in`);
    await page.getByLabel('Name').fill(name);
    await page.getByRole('button', { name: 'Sign in with this name' }).click();
    await visible(page.getByRole('heading', { name: 'Workspaces' })).toBeVisible();
  }

  /** The name of a new person with this role, to sign in with. */
  async member(tenant: TestTenant, role: 'viewer' | 'editor' | 'admin'): Promise<string> {
    const name = `${role}-${randomUUID().slice(0, 8)}`;
    await this.engine.api.member(tenant.owner, tenant.id, name, role);
    return name;
  }

  async capture(page: Page, name: string): Promise<void> {
    if (screenshots === undefined) return;
    await page.screenshot({ path: `${screenshots}/${name}.png`, fullPage: true });
  }
}
