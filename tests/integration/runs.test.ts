import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createIdentityStore, createPool, withTenant } from '@relay/persistence';
import { createLogger } from '@relay/telemetry';
import { assertProblem, field, TestApi, type Answer, type Person } from '../support/api.ts';

const node = (id: string, dependsOn: string[] = [], type = 'demo.extract') => ({
  id,
  type,
  handlerVersion: 1,
  dependsOn,
});
const diamond = {
  schemaVersion: 1,
  inputSchema: {
    type: 'object',
    required: ['url'],
    properties: { url: { type: 'string', maxLength: 300_000 } },
    additionalProperties: false,
  },
  nodes: [
    node('fetch', [], 'demo.fetch'),
    node('extract', ['fetch']),
    node('classify', ['fetch'], 'demo.classify'),
    node('notify', ['extract', 'classify'], 'demo.notify'),
  ],
};
const runTables = ['workflow_runs', 'task_runs', 'task_edges', 'run_events', 'idempotency_keys'];
const input = { url: 'https://example.test' };

const logger = createLogger({
  service: 'test',
  level: 'error',
  destination: { write: () => undefined },
});
let api: TestApi;
let owner: Person;
let tenant: string;
let workflow: string;

/** A new tenant for every test, so that counters and quotas start at zero. */
async function newTenant(person: Person): Promise<{ tenant: string; workflow: string }> {
  const tenant = await api.tenantOf(person);
  const base = `/tenants/${tenant}/workflows`;
  const created = await person.call('POST', base, { name: 'Diamond', definition: diamond });
  const workflow = field(created.body, 'id');
  await publish(person, tenant, workflow, 1);
  return { tenant, workflow };
}

async function publish(person: Person, tenant: string, workflow: string, revision: number) {
  const path = `/tenants/${tenant}/workflows/${workflow}/publish`;
  const answer = await person.call('POST', path, undefined, { 'if-match': `"${revision}"` });
  assert.equal(answer.status, 201, JSON.stringify(answer.body));
}

const start = (key: string, body: object = { input }, person = owner): Promise<Answer> =>
  person.call('POST', `/tenants/${tenant}/workflows/${workflow}/runs`, body, {
    'idempotency-key': key,
  });

/** Starts at the same time. Like a real client, repeats a 503 with the same key. */
function startTogether(requests: readonly (readonly [string, object?])[]): Promise<Answer[]> {
  return Promise.all(
    requests.map(async ([key, body]) => {
      let answer = await start(key, body);
      for (let retry = 0; answer.status === 503 && retry < 10; retry += 1) {
        await delay(200);
        answer = await start(key, body);
      }
      return answer;
    }),
  );
}

async function rows(table: string): Promise<number> {
  const result = await api.database.admin(
    `SELECT count(*)::int AS n FROM relay.${table} WHERE tenant_id = $1`,
    [tenant],
  );
  return Number(result.rows[0]?.['n']);
}

async function counters() {
  const result = await api.database.admin(
    `SELECT open_runs, ready_tasks, active_tasks FROM relay.tenant_runtime WHERE tenant_id = $1`,
    [tenant],
  );
  return result.rows[0];
}

async function assertNothingStored(): Promise<void> {
  for (const table of runTables) assert.equal(await rows(table), 0, table);
  assert.deepEqual(await counters(), { open_runs: 0, ready_tasks: 0, active_tasks: 0 });
}

const statuses = (answers: readonly Answer[]) => {
  const counts: Record<number, number> = {};
  for (const { status } of answers) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
};

before(async () => {
  api = await TestApi.start();
});
after(async () => {
  await api.stop();
});
beforeEach(async () => {
  owner = await api.person(`owner-${randomBytes(4).toString('hex')}`);
  ({ tenant, workflow } = await newTenant(owner));
});

describe('starting a run', () => {
  it('stores the whole graph, the first event, exact counters and an audit entry', async () => {
    const answer = await start('key-1');
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    const id = field(answer.body, 'id');
    assert.equal(answer.headers['location'], `/api/v1/tenants/${tenant}/runs/${id}`);
    assert.partialDeepStrictEqual(await owner.call('GET', `/tenants/${tenant}/runs/${id}`), {
      status: 200,
      body: { id, status: 'QUEUED', version: 1, input, total: 4, unfinished: 4, startedAt: null },
    });

    const tasks = await api.database.admin(
      `SELECT node_id, node_index, state, pending_parents, effect_class, max_attempts, timeout_ms
       FROM relay.task_runs WHERE run_id = $1 ORDER BY node_index`,
      [id],
    );
    const task = (index: number, state: string, parents: number, effect = 'PURE') => ({
      node_id: diamond.nodes[index]?.id,
      node_index: index,
      state,
      pending_parents: parents,
      effect_class: effect,
      max_attempts: 3,
      timeout_ms: 60_000,
    });
    assert.deepEqual(tasks.rows, [
      task(0, 'READY', 0),
      task(1, 'BLOCKED', 1),
      task(2, 'BLOCKED', 1),
      task(3, 'BLOCKED', 2, 'IDEMPOTENT'),
    ]);
    const edges = await api.database.admin(
      `SELECT p.node_id || '>' || c.node_id AS edge FROM relay.task_edges e
       JOIN relay.task_runs p ON p.id = e.parent_task_id
       JOIN relay.task_runs c ON c.id = e.child_task_id WHERE e.run_id = $1`,
      [id],
    );
    assert.deepEqual(edges.rows.map(({ edge }) => edge).sort(), [
      'classify>notify',
      'extract>notify',
      'fetch>classify',
      'fetch>extract',
    ]);
    const events = await api.database.admin(
      `SELECT e.seq, e.type, r.next_event_seq FROM relay.run_events e
       JOIN relay.workflow_runs r ON r.id = e.run_id WHERE e.run_id = $1`,
      [id],
    );
    assert.deepEqual(events.rows, [{ seq: '1', type: 'RUN_CREATED', next_event_seq: '2' }]);
    assert.deepEqual(await counters(), { open_runs: 1, ready_tasks: 1, active_tasks: 0 });
    const audit = await api.database.admin(
      "SELECT resource_id, actor_id FROM relay.audit_events WHERE tenant_id = $1 AND action = 'run.start'",
      [tenant],
    );
    assert.deepEqual(audit.rows, [{ resource_id: id, actor_id: owner.id }]);
  });

  it('needs a published version, a valid key and valid input', async () => {
    const path = `/tenants/${tenant}/workflows/${workflow}/runs`;
    assertProblem(await owner.call('POST', path, { input }), 400, 'INVALID_REQUEST');
    for (const key of ['', 'has space', 'x'.repeat(201), 'caf\u00e9']) {
      assertProblem(await start(key), 400, 'INVALID_REQUEST');
    }
    const invalid = [{}, { url: 1 }, { ...input, extra: 1 }, { url: 'a\0' }];
    for (const value of invalid) {
      assertProblem(await start('k', { input: value }), 422, 'INVALID_INPUT');
    }
    const large = { url: 'x'.repeat(262_144) };
    assertProblem(await start('k', { input: large }), 422, 'INVALID_INPUT');
    assertProblem(await start('k', { input, version: 2 }), 404, 'NOT_FOUND');

    const draft = await owner.call('POST', `/tenants/${tenant}/workflows`, { name: 'Draft only' });
    const unpublished = `/tenants/${tenant}/workflows/${field(draft.body, 'id')}/runs`;
    const answer = await owner.call('POST', unpublished, {}, { 'idempotency-key': 'k' });
    assertProblem(answer, 409, 'NOT_PUBLISHED');
    await assertNothingStored();
  });
});

describe('repeating a request', () => {
  it('50 identical requests at once create one run (F2)', async () => {
    const answers = await startTogether(Array.from({ length: 50 }, () => ['same']));
    assert.deepEqual(statuses(answers), { 202: 50 });
    assert.equal(new Set(answers.map(({ body }) => field(body, 'id'))).size, 1);
    const created = answers.filter(({ headers }) => headers['idempotency-replayed'] === 'false');
    assert.equal(created.length, 1);
    assert.equal(await rows('workflow_runs'), 1);
    assert.equal(await rows('task_runs'), 4);
    assert.deepEqual(await counters(), { open_runs: 1, ready_tasks: 1, active_tasks: 0 });
  });

  it('50 different requests at once create 50 runs with exact counters', async () => {
    const answers = await startTogether(Array.from({ length: 50 }, (_, i) => [`key-${i}`]));
    assert.deepEqual(statuses(answers), { 202: 50 });
    assert.equal(await rows('task_runs'), 200);
    assert.deepEqual(await counters(), { open_runs: 50, ready_tasks: 50, active_tasks: 0 });
  });

  it('refuses the same key for a different request, also at the same time', async () => {
    assert.equal((await start('key')).status, 202);
    const other = { input: { url: 'https://other.test' } };
    assertProblem(await start('key', other), 409, 'IDEMPOTENCY_MISMATCH');
    assertProblem(await start('key', { input, version: 1 }), 409, 'IDEMPOTENCY_MISMATCH');

    const race = await startTogether(
      Array.from({ length: 10 }, (_, i) => [
        'race',
        { input: { url: i % 2 === 0 ? 'https://a.test' : 'https://b.test' } },
      ]),
    );
    assert.deepEqual(statuses(race), { 202: 5, 409: 5 });
    assert.equal(await rows('workflow_runs'), 2);
  });

  it('returns the original run after a stricter version was published', async () => {
    const first = await start('key');
    const path = `/tenants/${tenant}/workflows/${workflow}/draft`;
    const definition = {
      ...diamond,
      inputSchema: { type: 'object', required: ['other'], properties: { other: { type: 'null' } } },
    };
    await owner.call('PATCH', path, { definition }, { 'if-match': '"1"' });
    await publish(owner, tenant, workflow, 2);
    const repeated = await start('key');
    assert.equal(repeated.status, 202);
    assert.deepEqual(repeated.body, first.body);
    assertProblem(await start('new-key'), 422, 'INVALID_INPUT');
    assert.partialDeepStrictEqual(await start('old-version', { input, version: 1 }), {
      status: 202,
      body: { version: 1 },
    });
  });

  it('keeps keys separate per caller, and forgets them after they expire', async () => {
    const editor = await api.member(owner, tenant, `ed-${randomUUID().slice(0, 8)}`, 'editor');
    const mine = await start('key');
    const theirs = await start('key', { input }, editor);
    assert.notEqual(field(mine.body, 'id'), field(theirs.body, 'id'));
    await api.database.admin(
      "UPDATE relay.idempotency_keys SET expires_at = now() - interval '1 second' WHERE tenant_id = $1",
      [tenant],
    );
    const later = await start('key', { input: { url: 'https://later.test' } });
    assert.equal(later.status, 202);
    assert.notEqual(field(later.body, 'id'), field(mine.body, 'id'));
    assert.deepEqual(
      (await start('key', { input: { url: 'https://later.test' } })).body,
      later.body,
    );
  });
});

describe('quotas', () => {
  const limit = (column: string, value: number) =>
    api.database.admin(`UPDATE relay.tenant_limits SET ${column} = $2 WHERE tenant_id = $1`, [
      tenant,
      value,
    ]);

  for (const column of ['max_open_runs', 'max_ready_tasks']) {
    it(`${column} is exact when many runs start at once`, async () => {
      await limit(column, 3);
      const answers = await startTogether(Array.from({ length: 20 }, (_, i) => [`key-${i}`]));
      assert.deepEqual(statuses(answers), { 202: 3, 429: 17 });
      const refused = answers.find(({ status }) => status === 429);
      assert.ok(refused);
      assertProblem(refused, 429, 'QUOTA_EXCEEDED');
      assert.equal(refused.headers['retry-after'], '5');
      assert.equal(await rows('workflow_runs'), 3);
      assert.equal(await rows('idempotency_keys'), 3); // A refused key can be used again.
      assert.deepEqual(await counters(), { open_runs: 3, ready_tasks: 3, active_tasks: 0 });
    });
  }
});

describe('when a start fails', () => {
  it('an error in the last statement leaves nothing behind', async () => {
    await api.database.admin(`
      CREATE FUNCTION public.fail_start() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
      CREATE TRIGGER fail_start BEFORE INSERT ON relay.audit_events
        FOR EACH ROW WHEN (NEW.action = 'run.start') EXECUTE FUNCTION public.fail_start()`);
    try {
      const answer = await start('key');
      assertProblem(answer, 500, 'INTERNAL_ERROR');
      assert.ok(!JSON.stringify(answer.body).includes('injected'));
      await assertNothingStored();
    } finally {
      await api.database.admin(
        'DROP TRIGGER fail_start ON relay.audit_events; DROP FUNCTION public.fail_start',
      );
    }
    assert.equal((await start('key')).status, 202);
  });

  /** Holds the tenant's lock, so that a start has reserved its key and is waiting. */
  async function whileStartWaits(act: (blocked: number) => Promise<void>): Promise<Answer> {
    return withTenant(api.pool, tenant, async (client) => {
      await client.query('SELECT 1 FROM relay.tenant_runtime FOR UPDATE');
      const pending = start('key');
      const deadline = performance.now() + 400;
      for (;;) {
        const waiting = await api.database.admin(
          `SELECT pid FROM pg_stat_activity
           WHERE wait_event_type = 'Lock' AND query LIKE '%relay.start_run%'`,
        );
        const pid = waiting.rows[0]?.['pid'];
        if (typeof pid === 'number') {
          await act(pid);
          return pending;
        }
        assert.ok(performance.now() < deadline, 'the start never waited for the lock');
      }
    });
  }

  it('a lost database connection leaves nothing, and the client can retry (F1)', async () => {
    const answer = await whileStartWaits(async (pid) => {
      await api.database.admin('SELECT pg_terminate_backend($1)', [pid]);
    });
    assertProblem(answer, 503, 'TEMPORARILY_UNAVAILABLE');
    await assertNothingStored();
    assert.equal((await start('key')).status, 202);
  });

  it('a database that stops answering is a temporary error, not an internal one', async () => {
    // The driver gives up 2 s after the statement timeout.
    const config = api.database.config('api', { poolMax: 1, statementTimeoutMs: 100 });
    const pool = createPool(config, 'relay-frozen', logger);
    const { container } = api.database;
    const signal = async (name: string, pid: number) => {
      const result = await container.exec(['bash', '-c', `kill -${name} ${pid}`]);
      assert.equal(result.exitCode, 0, result.output);
    };
    const backend = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pid = backend.rows[0]?.pid ?? assert.fail();
    await signal('STOP', pid);
    try {
      await assert.rejects(createIdentityStore(pool).tenantsOf(owner.id), {
        name: 'ApplicationError',
        code: 'TEMPORARILY_UNAVAILABLE',
      });
    } finally {
      await signal('CONT', pid);
    }
    assert.equal((await createIdentityStore(pool).tenantsOf(owner.id)).length, 1);
    await pool.end();
  });

  it('a lock that takes too long is a temporary error, not a hang', async () => {
    const answer = await whileStartWaits(() => Promise.resolve());
    assertProblem(answer, 503, 'TEMPORARILY_UNAVAILABLE');
    assert.equal(answer.headers['retry-after'], '1');
    await assertNothingStored();
  });
});

describe('access to runs', () => {
  it('viewers can read but not start, and refusals are audited', async () => {
    const viewer = await api.member(owner, tenant, `vi-${randomUUID().slice(0, 8)}`, 'viewer');
    assertProblem(await start('key', { input }, viewer), 403, 'FORBIDDEN');
    const run = field((await start('key')).body, 'id');
    assert.equal((await viewer.call('GET', `/tenants/${tenant}/runs/${run}`)).status, 200);
    const audit = await api.database.admin(
      "SELECT actor_id FROM relay.audit_events WHERE tenant_id = $1 AND outcome = 'DENIED'",
      [tenant],
    );
    assert.deepEqual(audit.rows, [{ actor_id: viewer.id }]);
  });

  it('tokens need the matching scope', async () => {
    const path = `/api/v1/tenants/${tenant}/workflows/${workflow}/runs`;
    const writer = await api.tokenFor(owner, tenant, ['run:write']);
    const reader = await api.tokenFor(owner, tenant, ['run:read']);
    const headers = (secret: string) => ({
      authorization: `Bearer ${secret}`,
      'idempotency-key': 'key',
    });
    const started = await api.send('POST', path, headers(writer.secret), { input });
    assert.equal(started.status, 202);
    assertProblem(
      await api.send('POST', path, headers(reader.secret), { input }),
      403,
      'FORBIDDEN',
    );
    const run = `/api/v1/tenants/${tenant}/runs/${field(started.body, 'id')}`;
    assert.equal((await api.send('GET', run, headers(reader.secret))).status, 200);
    assertProblem(await api.send('GET', run, headers(writer.secret)), 403, 'FORBIDDEN');
  });

  it("hides another tenant's workflows and runs", async () => {
    const run = field((await start('key')).body, 'id');
    const stranger = await api.person(`st-${randomUUID().slice(0, 8)}`);
    const own = await api.tenantOf(stranger);
    for (const [path, id] of [
      [`/tenants/${tenant}/runs/${run}`, run],
      [`/tenants/${own}/runs/${run}`, run],
    ] as const) {
      const answer = await stranger.call('GET', path);
      assertProblem(answer, 404, 'NOT_FOUND');
      assert.ok(!JSON.stringify(answer.body).includes(id));
    }
    for (const target of [tenant, own]) {
      const path = `/tenants/${target}/workflows/${workflow}/runs`;
      const answer = await stranger.call('POST', path, { input }, { 'idempotency-key': 'key' });
      assertProblem(answer, 404, 'NOT_FOUND');
    }
    await withTenant(api.pool, own, async (client) => {
      for (const table of runTables) {
        assert.equal((await client.query(`SELECT 1 FROM relay.${table}`)).rowCount, 0, table);
      }
    });
  });

  it('the database checks access again, in case it was withdrawn meanwhile', async () => {
    const version = await api.database.admin(
      'SELECT id FROM relay.workflow_versions WHERE tenant_id = $1',
      [tenant],
    );
    const direct = (kind: string, actor: string) =>
      api.pool.query(
        `SELECT * FROM relay.start_run($1, $2, $3, '{owner,admin,editor}', 'request-1', 'key',
           $4, $5, '{}')`,
        [tenant, kind, actor, randomBytes(32), version.rows[0]?.['id']],
      );
    const viewer = await api.member(owner, tenant, `vw-${randomUUID().slice(0, 8)}`, 'viewer');
    const token = await api.tokenFor(owner, tenant, ['run:write']);
    await owner.call('DELETE', `/tenants/${tenant}/api-tokens/${token.id}`);
    for (const [kind, actor] of [
      ['user', viewer.id],
      ['user', randomUUID()],
      ['token', token.id],
      ['token', owner.id],
      ['system', owner.id],
    ] as const) {
      await assert.rejects(direct(kind, actor), { code: 'RL003' }, kind);
    }
    await assertNothingStored();
  });
});

describe('stored runs', () => {
  it('cannot change once finished, and events never change', async () => {
    const run = field((await start('key')).body, 'id');
    await assert.rejects(
      api.database.admin("UPDATE relay.run_events SET type = 'X' WHERE run_id = $1", [run]),
      { code: 'RL004' },
    );
    await api.database.admin(
      `UPDATE relay.workflow_runs SET status = 'CANCELLED', finished_at = now(), unfinished = 0,
         ready = 0 WHERE id = $1`,
      [run],
    );
    await assert.rejects(
      api.database.admin(
        "UPDATE relay.workflow_runs SET status = 'RUNNING', finished_at = NULL WHERE id = $1",
        [run],
      ),
      { code: 'RL004' },
    );
  });

  it('cannot hold impossible combinations of state and fields', async () => {
    const run = field((await start('key')).body, 'id');
    const impossible = [
      "UPDATE relay.task_runs SET state = 'RUNNING' WHERE run_id = $1", // No lease.
      'UPDATE relay.task_runs SET lease_owner = gen_random_uuid() WHERE run_id = $1',
      "UPDATE relay.task_runs SET state = 'BLOCKED' WHERE run_id = $1 AND node_id = 'fetch'",
      "UPDATE relay.task_runs SET state = 'READY' WHERE run_id = $1 AND node_id = 'notify'",
      "UPDATE relay.workflow_runs SET status = 'SUCCEEDED' WHERE id = $1", // Not finished.
      'UPDATE relay.workflow_runs SET active = 5 WHERE id = $1',
    ];
    for (const statement of impossible) {
      await assert.rejects(api.database.admin(statement, [run]), { code: '23514' }, statement);
    }
  });
});
