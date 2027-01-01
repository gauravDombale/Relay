import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { registerDevLogin } from '@relay/api/dev-login';
import { createOidcSignIn } from '@relay/api/oidc';
import { buildServer } from '@relay/api/server';
import type { StreamTimes } from '@relay/api/stream';
import {
  AccessService,
  handlerCatalog,
  LimitService,
  WorkerStatusService,
  RunService,
  RunStreams,
  ScheduleService,
  WorkflowService,
  type StreamLimits,
} from '@relay/application';
import { Secret } from '@relay/config';
import {
  createIdentityStore,
  createPool,
  createTenantStores,
  migrate,
  type Pool,
} from '@relay/persistence';
import { createLogger, type Tracing } from '@relay/telemetry';
import {
  startDatabase,
  type TestDatabase,
  type TestDatabaseOptions,
  type TestIdentityProvider,
} from '@relay/test-support';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Headers = Record<string, string>;

export interface Answer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, unknown>>;
}

export interface Person {
  readonly id: string;
  readonly cookie: string;
  readonly csrf: string;
  readonly call: (
    method: Method,
    path: string,
    payload?: object,
    headers?: Headers,
  ) => Promise<Answer>;
}

/** Reads one text field from an unknown JSON body. */
export function field(body: unknown, name: string): string {
  assert.ok(typeof body === 'object' && body !== null);
  const value: unknown = Reflect.get(body, name);
  assert.ok(typeof value === 'string', `${name} is missing in ${JSON.stringify(body)}`);
  return value;
}

export function assertProblem(answer: Answer, status: number, code: string): void {
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.equal(field(answer.body, 'code'), code);
}

export interface TestApiOptions {
  readonly streamLimits?: Partial<StreamLimits>;
  readonly streamTimes?: Partial<StreamTimes>;
  readonly tracing?: Tracing;
  readonly database?: TestDatabaseOptions;
}

/** The real API on a real database. Requests skip the network but nothing else. */
export class TestApi {
  static readonly origin = 'http://relay.test';
  readonly database: TestDatabase;
  readonly pool: Pool;
  readonly app: FastifyInstance;
  readonly streams: RunStreams;
  readonly #lines: string[];

  private constructor(
    database: TestDatabase,
    pool: Pool,
    app: FastifyInstance,
    streams: RunStreams,
    lines: string[],
  ) {
    this.streams = streams;
    this.database = database;
    this.pool = pool;
    this.app = app;
    this.#lines = lines;
  }

  static async start(
    provider?: TestIdentityProvider,
    options: TestApiOptions = {},
  ): Promise<TestApi> {
    const lines: string[] = [];
    const destination = { write: (line: string) => void lines.push(line) };
    const logger = createLogger({ service: 'test', level: 'info', destination });
    const database = await startDatabase(options.database);
    try {
      await migrate(database.config('migrator'), logger);
    } catch (error) {
      await database.stop();
      throw error;
    }
    const pool = createPool(database.config('api', { poolMax: 10 }), 'relay-test', logger);
    const stores = createTenantStores(pool);
    const streams = new RunStreams(
      stores,
      (error) => {
        logger.warn({ err: error }, 'event streams ended');
      },
      options.streamLimits,
    );
    const app = await buildServer({
      logger,
      ...(options.tracing && { tracing: options.tracing }),
      probe: () => Promise.resolve({ ready: true, checks: {} }),
      // Every test person has the same address. The limits have tests of their own.
      ingress: { requestsPerMinute: 1_000_000, signInsPerMinute: 1_000_000, trustedProxies: [] },
      api: {
        identities: createIdentityStore(pool),
        access: new AccessService(stores),
        workflows: new WorkflowService(stores, handlerCatalog),
        runs: new RunService(stores),
        limits: new LimitService(stores),
        workers: new WorkerStatusService(stores),
        schedules: new ScheduleService(stores),
        streams,
        streamTimes: options.streamTimes ?? {},
        publicOrigin: TestApi.origin,
        signIn:
          provider &&
          createOidcSignIn(
            {
              issuer: provider.issuer,
              clientId: provider.clientId,
              clientSecret: new Secret(provider.clientSecret),
            },
            TestApi.origin,
          ),
        devLogin: registerDevLogin,
      },
    });
    return new TestApi(database, pool, app, streams, lines);
  }

  async stop(): Promise<void> {
    await this.app.close();
    await this.pool.end();
    await this.database.stop();
  }

  logs(): string {
    return this.#lines.join('');
  }

  async send(method: Method, url: string, headers: Headers, payload?: object): Promise<Answer> {
    const response = await this.app.inject({ method, url, headers, ...(payload && { payload }) });
    const body: unknown = response.body === '' ? undefined : response.json();
    return { status: response.statusCode, body, headers: response.headers };
  }

  async signedIn(cookie: string): Promise<Person> {
    const me = await this.send('GET', '/api/v1/me', { cookie });
    assert.equal(me.status, 200);
    assert.ok(typeof me.body === 'object' && me.body !== null && 'user' in me.body);
    const csrf = field(me.body, 'csrfToken');
    return {
      id: field(me.body.user, 'id'),
      cookie,
      csrf,
      call: (method, path, payload, headers) =>
        this.send(method, `/api/v1${path}`, { cookie, 'x-csrf-token': csrf, ...headers }, payload),
    };
  }

  async person(name: string): Promise<Person> {
    const response = await this.app.inject({
      method: 'POST',
      url: '/auth/dev-login',
      payload: { name },
    });
    assert.equal(response.statusCode, 204);
    const cookie = response.cookies.find((candidate) => candidate.name === 'relay_session');
    assert.ok(cookie);
    return this.signedIn(`relay_session=${cookie.value}`);
  }

  async tenantOf(owner: Person): Promise<string> {
    const created = await owner.call('POST', '/tenants', { name: 'Acme' });
    assert.equal(created.status, 201);
    return field(created.body, 'id');
  }

  /** Adds a new person to the tenant with the given role. */
  async member(owner: Person, tenant: string, name: string, role: string): Promise<Person> {
    const member = await this.person(name);
    const path = `/tenants/${tenant}/members/${member.id}`;
    assert.equal((await owner.call('PUT', path, { role })).status, 204);
    return member;
  }

  async tokenFor(owner: Person, tenant: string, scopes: string[]) {
    const path = `/tenants/${tenant}/api-tokens`;
    const created = await owner.call('POST', path, { name: 'ci', scopes });
    assert.equal(created.status, 201);
    return { id: field(created.body, 'id'), secret: field(created.body, 'secret') };
  }
}
