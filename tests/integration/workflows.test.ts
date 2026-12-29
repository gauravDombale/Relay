import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { withTenant } from '@relay/persistence';
import { assertProblem, field, TestApi, type Method, type Person } from '../support/api.ts';

const node = (id: string, dependsOn: string[] = []) => ({
  id,
  type: 'demo.extract',
  handlerVersion: 1,
  dependsOn,
});
const graph = (...nodes: object[]) => ({ schemaVersion: 1, nodes });
const ifMatch = (revision: number) => ({ 'if-match': `"${revision}"` });

let api: TestApi;
let owner: Person;
let tenant: string;
let base: string;

before(async () => {
  api = await TestApi.start();
  owner = await api.person('owner');
  tenant = await api.tenantOf(owner);
  base = `/tenants/${tenant}/workflows`;
});
after(async () => {
  await api.stop();
});

async function create(definition: object = graph(node('a')), name = 'Flow'): Promise<string> {
  const created = await owner.call('POST', base, { name, definition });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return field(created.body, 'id');
}
const repeat = (value: number, times: number) => Array.from({ length: times }, () => value);
const publish = (id: string, revision: number) =>
  owner.call('POST', `${base}/${id}/publish`, undefined, ifMatch(revision));
const save = (id: string, revision: number, definition: object, who = owner) =>
  who.call('PATCH', `${base}/${id}/draft`, { definition }, ifMatch(revision));

describe('drafts', () => {
  it('may be incomplete, and carry their revision as an ETag', async () => {
    const created = await owner.call('POST', base, { name: 'Empty' });
    const id = field(created.body, 'id');
    const draft = await owner.call('GET', `${base}/${id}/draft`);
    assert.equal(draft.headers['etag'], '"1"');
    assert.partialDeepStrictEqual(draft.body, {
      revision: 1,
      definition: { schemaVersion: 1, nodes: [] },
    });
    const saved = await save(id, 1, graph(node('a')));
    assert.equal(saved.status, 200);
    assert.equal(saved.headers['etag'], '"2"');
  });

  it('let exactly one of many simultaneous editors win', async () => {
    const id = await create();
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) => save(id, 1, graph(node(`editor${i}`)))),
    );
    assert.deepEqual(answers.map(({ status }) => status).sort(), [200, ...repeat(412, 7)]);
    const loser = answers.find(({ status }) => status === 412);
    assert.ok(loser);
    assertProblem(loser, 412, 'REVISION_MISMATCH');
    const winner = answers.findIndex(({ status }) => status === 200);
    const draft = await owner.call('GET', `${base}/${id}/draft`);
    assert.partialDeepStrictEqual(draft.body, {
      revision: 2,
      definition: { nodes: [{ id: `editor${winner}` }] },
    });
  });

  it('cannot be saved or published without a usable If-Match', async () => {
    const id = await create();
    const requests: [Method, string, object?][] = [
      ['PATCH', `${base}/${id}/draft`, { definition: graph() }],
      ['POST', `${base}/${id}/publish`],
    ];
    for (const [method, path, payload] of requests) {
      assertProblem(await owner.call(method, path, payload), 428, 'PRECONDITION_REQUIRED');
      for (const value of ['*', '1', 'W/"1"', '"1", "2"', '"0"', '"99999999999"']) {
        const answer = await owner.call(method, path, payload, { 'if-match': value });
        assertProblem(answer, 400, 'INVALID_REQUEST');
      }
    }
  });

  it('refuse JSON that PostgreSQL cannot store unchanged', async () => {
    const id = await create();
    const deep = JSON.parse(`${'{"a":'.repeat(40)}1${'}'.repeat(40)}`) as unknown;
    for (const definition of [{ text: 'a\0b' }, { text: '\ud800' }, { deep }]) {
      assertProblem(await save(id, 1, definition), 422, 'INVALID_DEFINITION');
    }
  });
});

describe('large drafts', () => {
  it('are accepted up to 1 MiB and refused above it', async () => {
    const id = await create();
    const sized = (bytes: number) => ({ text: 'x'.repeat(bytes - '{"text":""}'.length) });
    assertProblem(await save(id, 1, sized(1_048_577)), 422, 'INVALID_DEFINITION');
    assert.equal((await save(id, 1, sized(1_048_576))).status, 200);
    assertProblem(await save(id, 2, sized(1_300_000)), 413, 'PAYLOAD_TOO_LARGE');
  });
});

describe('publishing', () => {
  it('reports every problem with a code and location, and stores nothing', async () => {
    const definition = graph(node('a', ['b']), node('b', ['a']), node('c', ['missing']), {
      ...node('d'),
      type: 'unknown.type',
    });
    const id = await create(definition);
    for (const answer of [
      await owner.call('POST', `${base}/${id}/validate`),
      await publish(id, 1),
    ]) {
      assertProblem(answer, 422, 'INVALID_DEFINITION');
      const text = JSON.stringify(answer.body);
      assert.match(text, /"UNKNOWN_DEPENDENCY"/);
      assert.match(text, /"UNKNOWN_HANDLER"/);
    }
    const cyclic = await create(graph(node('a', ['b']), node('b', ['a'])));
    assert.match(JSON.stringify((await publish(cyclic, 1)).body), /"GRAPH_CYCLE"/);
    const versions = await api.database.admin(
      'SELECT 1 FROM relay.workflow_versions WHERE workflow_id = ANY ($1)',
      [[id, cyclic]],
    );
    assert.equal(versions.rowCount, 0);
  });

  it('adds a version only when the content changed', async () => {
    const id = await create(graph(node('a')));
    const first = await publish(id, 1);
    assert.equal(first.status, 201);
    assert.partialDeepStrictEqual(first.body, {
      version: 1,
      definition: { runTimeoutMs: 86400000 },
    });
    const check = await owner.call('POST', `${base}/${id}/validate`);
    assert.equal(field(check.body, 'contentHash'), field(first.body, 'contentHash'));

    const { id: nodeId, ...rest } = node('a');
    await save(id, 1, { nodes: [{ ...rest, id: nodeId }], schemaVersion: 1 }); // Only key order.
    const same = await publish(id, 2);
    assert.equal(same.status, 200);
    assert.deepEqual(same.body, first.body);

    await save(id, 2, graph(node('a'), node('b', ['a'])));
    assert.partialDeepStrictEqual(await publish(id, 3), { status: 201, body: { version: 2 } });
    const old = await owner.call('GET', `${base}/${id}/versions/1`);
    assert.deepEqual(old.body, first.body);
    assert.partialDeepStrictEqual((await owner.call('GET', `${base}/${id}`)).body, {
      latestVersion: 2,
    });
  });

  it('creates one version when clients publish at the same time', async () => {
    const id = await create();
    const answers = await Promise.all(Array.from({ length: 8 }, () => publish(id, 1)));
    assert.deepEqual(answers.map(({ status }) => status).sort(), [...repeat(200, 7), 201]);
    assert.equal(new Set(answers.map(({ body }) => field(body, 'id'))).size, 1);
  });

  it('publishes only the revision the caller has seen', async () => {
    const id = await create();
    await save(id, 1, graph(node('changed')));
    assertProblem(await publish(id, 1), 412, 'REVISION_MISMATCH');
  });

  it('versions cannot change, even for the owner of the table', async () => {
    const id = await create();
    await publish(id, 1);
    const changes = [
      "UPDATE relay.workflow_versions SET definition = '{}' WHERE workflow_id = $1",
      'DELETE FROM relay.workflow_versions WHERE workflow_id = $1',
    ];
    for (const statement of changes) {
      await assert.rejects(api.database.admin(statement, [id]), { code: 'RL004' });
      await assert.rejects(
        withTenant(api.pool, tenant, (client) => client.query(statement, [id])),
        { code: '42501' },
      );
    }
  });
});

describe('lists', () => {
  it('return every workflow once, even when they share a creation time', async () => {
    const lister = await api.person('lister');
    const own = await api.tenantOf(lister);
    const path = `/tenants/${own}/workflows`;
    const expected: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const created = await lister.call('POST', path, { name: `w${i}` });
      expected.push(field(created.body, 'id'));
    }
    await api.database.admin(
      "UPDATE relay.workflows SET created_at = '2026-01-01T00:00:00.123456Z' WHERE id = ANY ($1)",
      [expected.slice(0, 5)],
    );
    const seen: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages += 1) {
      assert.ok(pages < 10, 'the cursor does not advance');
      const answer = await lister.call('GET', `${path}?limit=2${cursor && `&cursor=${cursor}`}`);
      const page = answer.body as { items: { id: string }[]; nextCursor: string | null };
      seen.push(...page.items.map(({ id }) => id));
      cursor = page.nextCursor;
    }
    assert.deepEqual(seen.toSorted(), expected.toSorted());
  });

  it('refuse invalid limits and cursors', async () => {
    for (const limit of ['0', '101', '-1', '1e1', 'x']) {
      assertProblem(await owner.call('GET', `${base}?limit=${limit}`), 400, 'INVALID_REQUEST');
    }
    const id = randomUUID();
    for (const text of ['x', `2026-02-31T00:00:00.000000Z_${id}`, "2026' OR 1=1 --"]) {
      const cursor = Buffer.from(text).toString('base64url');
      assertProblem(await owner.call('GET', `${base}?cursor=${cursor}`), 422, 'INVALID_INPUT');
    }
  });
});

describe('the history of a workflow', () => {
  const versionsOf = async (id: string, query = '') => {
    const answer = await owner.call('GET', `${base}/${id}/versions${query}`);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body as { items: Record<string, unknown>[]; nextCursor: string | null };
  };

  it('lists every version once, newest first, without the definitions', async () => {
    const id = await create();
    assert.deepEqual(await versionsOf(id), { items: [], nextCursor: null });
    await publish(id, 1);
    for (let revision = 1; revision < 5; revision += 1) {
      await save(id, revision, graph(node(`a${revision}`)));
      assert.equal((await publish(id, revision + 1)).status, 201);
    }
    await publish(await create(graph(node('other'))), 1);
    const seen: Record<string, unknown>[] = [];
    let query = '?limit=2';
    for (let pages = 0; query !== ''; pages += 1) {
      assert.ok(pages < 5, 'the cursor does not advance');
      const { items, nextCursor } = await versionsOf(id, query);
      seen.push(...items);
      query = nextCursor === null ? '' : `?limit=2&cursor=${nextCursor}`;
    }
    assert.deepEqual(
      seen.map(({ version }) => version),
      [5, 4, 3, 2, 1],
    );
    const { body } = await owner.call('GET', `${base}/${id}/versions/5`);
    const { contentHash, publishedAt } = body as Record<string, unknown>;
    assert.deepEqual(seen[0], { version: 5, contentHash, publishedAt });
  });

  it('refuses a cursor that is not from this list', async () => {
    const id = await create();
    for (const cursor of ['0', '-1', '1e3', '9999999999', '1%20OR%201=1']) {
      const answer = await owner.call('GET', `${base}/${id}/versions?cursor=${cursor}`);
      assertProblem(answer, 422, 'INVALID_INPUT');
    }
  });

  it('is not found for a workflow that does not exist', async () => {
    const answer = await owner.call('GET', `${base}/${randomUUID()}/versions`);
    assertProblem(answer, 404, 'NOT_FOUND');
  });
});

describe('task types', () => {
  it('are exactly those that a definition may use', async () => {
    const answer = await owner.call('GET', `/tenants/${tenant}/task-types`);
    const { items } = answer.body as { items: { type: string; version: number }[] };
    assert.ok(items.length > 0);
    const nodes = items.map(({ type, version }, index) => ({
      id: `n${index}`,
      type,
      handlerVersion: version,
    }));
    const id = await create(graph(...nodes));
    assert.equal((await owner.call('POST', `${base}/${id}/validate`)).status, 200);
    assert.partialDeepStrictEqual(
      items.find(({ type, version }) => type === 'demo.charge' && version === 2),
      { effectClass: 'NON_IDEMPOTENT', configSchema: { type: 'object' } },
    );
  });
});

describe('access to workflows', () => {
  const reads = (id: string): [Method, string, object?][] => [
    ['GET', base],
    ['GET', `${base}/${id}`],
    ['GET', `${base}/${id}/draft`],
    ['GET', `${base}/${id}/versions`],
    ['GET', `${base}/${id}/versions/1`],
    ['GET', `/tenants/${tenant}/task-types`],
  ];
  const writes = (id: string): [Method, string, object?][] => [
    ['POST', base, { name: 'x' }],
    ['PATCH', `${base}/${id}/draft`, { definition: graph() }],
    ['POST', `${base}/${id}/validate`],
    ['POST', `${base}/${id}/publish`],
  ];
  const audit = (): [Method, string, object?] => ['GET', `/tenants/${tenant}/audit-events`];

  it('follows the role table', async () => {
    const id = await create();
    await publish(id, 1);
    const cases = [
      { role: 'viewer', allowed: reads(id), refused: [...writes(id), audit()] },
      { role: 'editor', allowed: [...reads(id), ...writes(id)], refused: [audit()] },
      { role: 'admin', allowed: [...reads(id), ...writes(id), audit()], refused: [] },
    ];
    for (const { role, allowed, refused } of cases) {
      const member = await api.member(owner, tenant, `wf-${role}`, role);
      for (const [method, path, payload] of refused) {
        assertProblem(await member.call(method, path, payload, ifMatch(1)), 403, 'FORBIDDEN');
      }
      const draft = await owner.call('GET', `${base}/${id}/draft`);
      const current = String(draft.headers['etag']);
      for (const [method, path, payload] of allowed) {
        // Saving an empty draft makes later checks fail with 412 or 422, which is not a refusal.
        const { status } = await member.call(method, path, payload, { 'if-match': current });
        assert.ok([200, 201, 412, 422].includes(status), `${role} ${method} ${path}: ${status}`);
      }
    }
  });

  it('follows token scopes', async () => {
    const id = await create();
    await publish(id, 1);
    const { secret } = await api.tokenFor(owner, tenant, ['workflow:read']);
    const headers = { authorization: `Bearer ${secret}`, ...ifMatch(1) };
    for (const [method, path] of reads(id)) {
      assert.equal((await api.send(method, `/api/v1${path}`, headers)).status, 200, path);
    }
    for (const [method, path, payload] of [...writes(id), audit()]) {
      const answer = await api.send(method, `/api/v1${path}`, headers, payload);
      assertProblem(answer, 403, 'FORBIDDEN');
    }
  });

  it("hides another tenant's workflows, whichever tenant is in the URL", async () => {
    const id = await create();
    await publish(id, 1);
    const stranger = await api.person('stranger');
    const own = await api.tenantOf(stranger);
    for (const [method, path, payload] of [...reads(id), ...writes(id), audit()]) {
      assertProblem(await stranger.call(method, path, payload, ifMatch(1)), 404, 'NOT_FOUND');
    }
    const foreign = [...reads(id), ...writes(id)].filter(([, path]) => path.includes(id));
    for (const [method, path, payload] of foreign) {
      const moved = path.replace(tenant, own);
      assertProblem(await stranger.call(method, moved, payload, ifMatch(1)), 404, 'NOT_FOUND');
    }
    // The same at the database, without any WHERE clause.
    await withTenant(api.pool, own, async (client) => {
      for (const table of ['workflows', 'workflow_drafts', 'workflow_versions']) {
        assert.equal((await client.query(`SELECT 1 FROM relay.${table}`)).rowCount, 0, table);
      }
      await assert.rejects(
        client.query(
          `INSERT INTO relay.workflow_versions
             (tenant_id, workflow_id, version_no, definition, content_hash)
           VALUES ($1, $2, 9, '{}', decode(repeat('00', 32), 'hex'))`,
          [own, id],
        ),
        { code: '23503' }, // The composite key refuses a link to another tenant's workflow.
      );
    }).catch((error: unknown) => {
      // The refused insert aborts the transaction, which is reported at commit.
      assert.equal((error as Error).name, 'TransactionAbortedError');
    });
  });

  it('records changes in the audit log', async () => {
    const id = await create();
    await save(id, 1, graph(node('a'), node('b')));
    await publish(id, 2);
    const answer = await owner.call('GET', `/tenants/${tenant}/audit-events?limit=3`);
    const { items } = answer.body as { items: Record<string, unknown>[] };
    assert.deepEqual(
      items.map(({ action, resourceId, actorId, outcome }) => [
        action,
        resourceId,
        actorId,
        outcome,
      ]),
      ['workflow.publish', 'workflow.draft.update', 'workflow.create'].map((action) => [
        action,
        id,
        owner.id,
        'ALLOWED',
      ]),
    );
  });

  it('names who did it, but nobody outside the tenant', async () => {
    const id = randomUUID().slice(0, 8);
    const admin = await api.member(owner, tenant, `reader-${id}`, 'admin');
    const editor = await api.member(owner, tenant, `gone-${id}`, 'editor');
    const token = await api.tokenFor(owner, tenant, ['workflow:write']);
    const authorization = `Bearer ${token.secret}`;
    const made = await api.send('POST', `/api/v1${base}`, { authorization }, { name: 'By token' });
    assert.equal(made.status, 201);
    assert.equal((await editor.call('POST', base, { name: 'By editor' })).status, 201);
    const latest = async () => {
      const answer = await admin.call('GET', `/tenants/${tenant}/audit-events?limit=2`);
      const { items } = answer.body as { items: Record<string, unknown>[] };
      return items.map(({ action, actorId, actorName }) => [action, actorId, actorName]);
    };
    assert.deepEqual(await latest(), [
      ['workflow.create', editor.id, `gone-${id}`],
      ['workflow.create', token.id, 'ci'],
    ]);
    // Relay shows the profile of a person only to workspaces that they belong to.
    const removed = await owner.call('DELETE', `/tenants/${tenant}/members/${editor.id}`);
    assert.equal(removed.status, 204);
    const [, before] = await latest();
    assert.deepEqual(before, ['workflow.create', editor.id, null]);
  });
});
