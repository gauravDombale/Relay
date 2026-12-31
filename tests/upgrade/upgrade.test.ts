import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { address, fetchStaging, folder, liveColour, port } from '../../scripts/staging-client.mjs';
import { Visitor } from '../support/visitor.ts';

// Replaces the running staging release by a newer one with a new migration, and goes back.
// Start staging first with `npm run staging:up`. At the end, it runs what it ran before.

const execute = promisify(execFile);
const run = async (program: string, args: string[], options: { cwd?: string } = {}) =>
  (await execute(program, args, { ...options, maxBuffer: 1e8 })).stdout.trim();
const staging = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  execute('node', ['scripts/staging.mjs', ...args], {
    env: { ...process.env, ...env },
    maxBuffer: 1e8,
  });
const sql = (statement: string) => {
  const psql = ['psql', '-U', 'postgres', '-d', 'relay', '-v', 'ON_ERROR_STOP=1', '-Atc'];
  return run('docker', ['exec', 'relay-staging-postgres-1', ...psql, statement]);
};
const migration = '0999_upgrade_test';
const newColumn = () =>
  sql(`SELECT count(*) FROM information_schema.columns WHERE column_name = 'upgrade_test'`);
const forget = () =>
  sql(`ALTER TABLE relay.workflow_runs DROP COLUMN IF EXISTS upgrade_test;
    DELETE FROM relay.schema_migrations WHERE name = '${migration}'`);

const recordOf = async (colour: string) =>
  JSON.parse(await readFile(`${folder}/.state/${colour}.json`, 'utf8')) as { version: string };
const liveVersion = async () => (await recordOf(await liveColour())).version;
/** What really runs, and not what the script wrote down. */
async function programs(): Promise<string[]> {
  const format = '{{.Label "com.docker.compose.project"}} {{.Image}} {{.Names}}';
  const lines = (await run('docker', ['ps', '--no-trunc', '--format', format])).split('\n');
  return lines.filter((line) => /^relay-staging-(blue|green) /.test(line)).sort();
}

let clone: string;
let first: string;
let second: { version: string; images: Record<string, { id: string }> };
let secondFile: string;
let forgotten: string | undefined;
let otherRecord: string;

before(async () => {
  first = await liveVersion().catch(() => assert.fail('Start staging: npm run staging:up'));
  assert.notEqual((await programs()).length, 0, 'Staging does not run: npm run staging:up');
  const other = (await liveColour()) === 'blue' ? 'green' : 'blue';
  otherRecord = `${folder}/.state/${other}.json`;
  forgotten = await readFile(otherRecord, 'utf8').catch(() => undefined);
  await forget(); // An earlier test may have been interrupted.

  clone = await mkdtemp(join(tmpdir(), 'relay-upgrade-test-'));
  await run('git', ['clone', '--quiet', process.cwd(), clone]);
  const migrations = join(clone, 'packages/persistence/migrations');
  await writeFile(
    join(migrations, `${migration}.sql`),
    `-- Up Migration\nALTER TABLE relay.workflow_runs ADD COLUMN upgrade_test integer NOT NULL DEFAULT 0;\n`,
  );
  // The new version only becomes ready with its migration.
  const file = join(clone, 'packages/persistence/src/migrate.ts');
  const source = await readFile(file, 'utf8');
  const changed = source.replace(/requiredMigration = '\w+'/, `requiredMigration = '${migration}'`);
  assert.notEqual(changed, source);
  await writeFile(file, changed);
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  await run('git', ['add', '--all'], { cwd: clone });
  await run('git', [...author, 'commit', '--quiet', '--message', `test ${clone}`], { cwd: clone });
  const built = await run('node', ['scripts/release.mjs', 'build'], { cwd: clone });
  secondFile = join(clone, built);
  second = JSON.parse(await readFile(secondFile, 'utf8')) as typeof second;
});

after(async () => {
  if ((await liveVersion()) !== first) await staging(['rollback']);
  await forget();
  await (forgotten === undefined
    ? rm(otherRecord, { force: true })
    : writeFile(otherRecord, forgotten));
  const tags = Object.keys(second.images).map((name) => `relay/${name}:${second.version}`);
  await run('docker', ['image', 'rm', '--force', ...tags]);
  await rm(clone, { recursive: true, force: true });
});

interface Workspace {
  readonly base: string;
  readonly quick: string;
  readonly long: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** Two workflows and a token. */
async function prepare(person: Visitor, id: string): Promise<Workspace> {
  const base = `/tenants/${id}`;
  const workflow = async (kind: string, nodes: number, durationMs: number) => {
    const definition = {
      schemaVersion: 1,
      nodes: Array.from({ length: nodes }, (_, index) => ({
        id: `n${index}`,
        type: 'demo.fetch',
        handlerVersion: 1,
        config: { durationMs },
        ...(index > 0 && { dependsOn: [`n${index - 1}`] }),
      })),
    };
    const name = `${kind} ${randomUUID().slice(0, 8)}`;
    const made = await person.json('POST', `${base}/workflows`, { name, definition });
    const path = `${base}/workflows/${String(made['id'])}`;
    await person.json('POST', `${path}/publish`, undefined, { 'if-match': '"1"' });
    return `/api/v1${path}/runs`;
  };
  const scopes = ['run:read', 'run:write'];
  const token = { name: 'load', scopes, lifetimeDays: 1 };
  const { secret } = await person.json('POST', `${base}/api-tokens`, token);
  return {
    base: `/api/v1${base}`,
    quick: await workflow('Quick', 2, 50),
    long: await workflow('Long', 40, 1_500),
    headers: { authorization: `Bearer ${String(secret)}`, 'content-type': 'application/json' },
  };
}

const startRun = (path: string, headers: Workspace['headers']) =>
  fetchStaging(path, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': randomUUID() },
    body: '{"input":{}}',
  });

/** Everything that people and programs do meanwhile. Nothing is ever asked a second time. */
class Load {
  readonly answers: Record<string, number> = {};
  readonly accepted: string[] = [];
  readonly #stop = new AbortController();
  readonly #open: Promise<void>[] = [];
  readonly #person: Visitor;
  readonly #workspaces: readonly Workspace[];
  #turn = 0;

  private constructor(person: Visitor, workspaces: readonly Workspace[]) {
    this.#person = person;
    this.#workspaces = workspaces;
  }

  static async start(t: TestContext): Promise<Load> {
    const person = new Visitor();
    await person.signIn();
    // The same workspaces each time, because an account may only create a few. More than one, as in
    // real use: all changes of one workspace wait for the same lock.
    const name = 'Upgrade test';
    const { tenants } = await person.json('GET', '/me');
    const known = (tenants as { id: string; name: string }[]).filter((one) => one.name === name);
    while (known.length < 4) {
      const { id } = await person.json('POST', '/tenants', { name });
      known.push({ id: String(id), name });
    }
    const workspaces: Workspace[] = [];
    for (const { id } of known.slice(0, 4)) workspaces.push(await prepare(person, id));
    const load = new Load(person, workspaces);
    const every = async (ms: number, action: () => Promise<void>) => {
      while (!load.#stop.signal.aborted) {
        load.#open.push(action());
        await delay(ms);
      }
    };
    load.#open.push(
      every(100, () => load.#startRun()),
      every(100, () => load.#list()),
      every(200, () => load.#count('page', fetchStaging('/sign-in'))),
      every(500, () => load.#count('session', person.send('GET', '/api/v1/me'))),
      every(1_000, () => load.#uploadSlowly()),
    );
    t.after(() => {
      load.#stop.abort();
    });
    return load;
  }

  /** Each request goes to the next workspace. */
  #next(): Workspace {
    this.#turn += 1;
    return this.#workspaces[this.#turn % this.#workspaces.length] ?? assert.fail();
  }

  async #count(what: string, answer: Promise<{ status: number | string }>): Promise<void> {
    const status = await answer.then(
      ({ status }) => status,
      (error: unknown) => String(error),
    );
    const key = `${what} ${status}`;
    this.answers[key] = (this.answers[key] ?? 0) + 1;
  }

  async #accept(what: string, answer: Promise<{ status: number; text: string }>) {
    await this.#count(what, answer);
    const { status, text } = await answer.catch(() => ({ status: 0, text: '' }));
    if (status === 202) this.accepted.push((JSON.parse(text) as { id: string }).id);
  }

  #list(): Promise<void> {
    const { base, headers } = this.#next();
    return this.#count('list', fetchStaging(`${base}/runs`, { headers }));
  }

  #startRun(): Promise<void> {
    const { quick, headers } = this.#next();
    return this.#accept('start', startRun(quick, headers));
  }

  /** A request that takes 6 s to arrive, so some are always under way. */
  #uploadSlowly(): Promise<void> {
    const { quick, headers: own } = this.#next();
    const parts = ['{"input":{}', ...Array<string>(11).fill('          '), '}'];
    const answer = (async () => {
      const ca = await readFile(`${folder}/.state/proxy.crt`);
      return new Promise<{ status: number; text: string }>((resolve, reject) => {
        const { hostname: servername, host } = address.relay;
        const length = String(parts.join('').length);
        const key = { 'idempotency-key': randomUUID(), 'content-length': length };
        const headers = { host, ...own, ...key };
        const options = { host: '127.0.0.1', port, servername, ca, method: 'POST', headers };
        const outgoing = request({ ...options, path: quick }, (response) => {
          let text = '';
          response.on('data', (chunk: Buffer) => (text += chunk.toString()));
          response.on('end', () => {
            resolve({ status: response.statusCode ?? 0, text });
          });
          response.on('close', () => {
            reject(new Error('the answer broke off')); // Changes nothing after an answer that ended.
          });
        });
        outgoing.setTimeout(15_000, () => outgoing.destroy(new Error('no answer')));
        outgoing.on('error', reject);
        void (async () => {
          for (const part of parts) {
            outgoing.write(part);
            await delay(500);
          }
          outgoing.end();
        })();
      });
    })();
    return this.#accept('slow start', answer);
  }

  /** Follows one long run as a browser does: when the stream ends early, it asks for the rest. */
  async follow(): Promise<{ connections: number; events: number[]; status: string }> {
    const { base, long, headers } = this.#next();
    const started = await startRun(long, headers);
    assert.equal(started.status, 202, started.text);
    const { id } = JSON.parse(started.text) as { id: string };
    const path = `${base}/runs/${id}`;
    const events: number[] = [];
    for (let connections = 1; ; connections += 1) {
      const stream = await this.#person.send('GET', `${path}/events/stream`, undefined, {
        'last-event-id': String(events.at(-1) ?? 0),
      });
      assert.equal(stream.status, 200, stream.text);
      for (const [, sequence] of stream.text.matchAll(/^id: ?(\d+)$/gm)) {
        events.push(Number(sequence));
      }
      if (stream.text.includes('event: end')) {
        const run = JSON.parse((await fetchStaging(path, { headers })).text) as { status: string };
        this.accepted.push(id);
        return { connections, events, status: run.status };
      }
      await delay(100);
    }
  }

  /** Ends the load, and checks that nobody noticed anything. */
  async finish(t: TestContext): Promise<void> {
    this.#stop.abort();
    await Promise.all(this.#open);
    t.diagnostic(JSON.stringify(this.answers));
    assert.deepEqual(Object.keys(this.answers).sort(), [
      'list 200',
      'page 200',
      'session 200',
      'slow start 202',
      'start 202',
    ]);
    const ids = this.accepted.map((id) => `'${id}'`).join();
    const open = `SELECT count(*) FROM relay.workflow_runs WHERE finished_at IS NULL AND id IN (${ids})`;
    for (let tries = 0; tries < 60 && (await sql(open)) !== '0'; tries += 1) await delay(1_000);
    const outcome = await sql(
      `SELECT count(*) || ' ' || count(*) FILTER (WHERE status = 'SUCCEEDED')
       FROM relay.workflow_runs WHERE id IN (${ids})`,
    );
    assert.equal(outcome, `${this.accepted.length} ${this.accepted.length}`, 'every run succeeded');
    // No task was done twice, so no worker left one behind.
    const repeated = await sql(
      `SELECT count(*) FROM relay.task_attempts WHERE run_id IN (${ids})
       AND (attempt_no > 1 OR outcome <> 'SUCCEEDED')`,
    );
    assert.equal(repeated, '0');
  }
}

async function replace(t: TestContext, args: string[]): Promise<void> {
  const load = await Load.start(t);
  const followed = load.follow();
  await delay(3_000);
  const began = performance.now();
  await staging(args);
  t.diagnostic(`took ${Math.round((performance.now() - began) / 1_000)} s`);
  await delay(2_000);
  await load.finish(t);
  const { connections, events, status } = await followed;
  assert.equal(status, 'SUCCEEDED');
  assert.ok(connections > 1, 'the old release ended the stream');
  assert.deepEqual(
    events,
    events.map((_, index) => index + 1),
    'no event is missing or came twice',
  );
}

describe('a running system', () => {
  it('gets a new version and a new schema, and nobody notices (F23)', async (t) => {
    await replace(t, ['up', secondFile]);
    assert.equal(await liveVersion(), second.version);
    assert.equal(await newColumn(), '1');
    // The old release is gone completely, and only then.
    const images = (await programs()).map((line) => line.split(' ')[1]);
    const { api, web, scheduler, worker } = second.images;
    const expected = [api, web, scheduler, worker, worker].map((image) => image?.id);
    assert.deepEqual(images.sort(), expected.sort());
  });

  it('goes back to the old version on the new schema, and nobody notices (F24)', async (t) => {
    await replace(t, ['rollback']);
    assert.equal(await liveVersion(), first);
    assert.equal(await newColumn(), '1', 'the schema is not turned back');
    assert.equal((await programs()).length, 5);
  });

  it('keeps the old version if the new one does not start (F25)', async (t) => {
    const load = await Load.start(t);
    const before = await programs();
    // A setting that every program refuses.
    const refused = { LOG_LEVEL: 'nonsense' };
    await assert.rejects(staging(['up', secondFile], refused), /The old one still runs/);
    await load.finish(t);
    assert.deepEqual(await programs(), before, 'the same containers as before');
    assert.equal(await liveVersion(), first);
  });
});
