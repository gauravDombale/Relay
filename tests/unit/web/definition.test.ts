import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  addTask,
  changeTask,
  descendantsOf,
  readTasks,
  refuseName,
  removeTask,
  renameTask,
  taskOfPath,
} from '@relay/web/definition';
import { readJsonObject, sameJson, withField, type JsonObject } from '@relay/web/json';

const draft: JsonObject = {
  schemaVersion: 1,
  future: { kept: true },
  nodes: [
    { id: 'fetch', type: 'demo.fetch', handlerVersion: 1, note: 'kept' },
    {
      id: 'extract',
      type: 'demo.extract',
      handlerVersion: 1,
      dependsOn: ['fetch'],
      input: {
        page: { $ref: { from: 'node', node: 'fetch', path: ['body'] } },
        run: { $ref: { from: 'run', path: ['fetch'] } },
        text: 'fetch',
      },
    },
  ],
};
const extract = { type: 'demo.extract', version: 1 };

describe('editing a draft', () => {
  it('changes one field and keeps every other, known or not', () => {
    const before = structuredClone(draft);
    const changed = changeTask(draft, 0, 'timeoutMs', 5_000);
    assert.deepEqual(changed['future'], { kept: true });
    assert.deepEqual((changed['nodes'] as unknown[])[0], {
      id: 'fetch',
      type: 'demo.fetch',
      handlerVersion: 1,
      note: 'kept',
      timeoutMs: 5_000,
    });
    assert.deepEqual(changeTask(changed, 0, 'timeoutMs', undefined), draft);
    assert.deepEqual(draft, before, 'the saved draft is not touched');
  });

  it('adds tasks with free names', () => {
    const once = addTask(draft, extract, 'extract');
    const twice = addTask(once, extract, undefined);
    assert.deepEqual(
      readTasks(twice)?.map(({ id, dependsOn }) => [id, ...dependsOn]),
      [['fetch'], ['extract', 'fetch'], ['extract-2', 'extract'], ['extract-3']],
    );
    assert.equal(readTasks(addTask({}, extract, undefined))?.length, 1);
  });

  it('renames a task in the arrows and in the references to its output, and nowhere else', () => {
    const tasks = readTasks(renameTask(draft, 0, 'download'));
    assert.equal(tasks?.[0]?.id, 'download');
    assert.deepEqual(tasks[1]?.dependsOn, ['download']);
    assert.deepEqual(tasks[1].input, {
      page: { $ref: { from: 'node', node: 'download', path: ['body'] } },
      run: { $ref: { from: 'run', path: ['fetch'] } },
      text: 'fetch',
    });
  });

  it('refuses names that are taken or not allowed', () => {
    assert.match(refuseName(draft, 0, 'extract') ?? '', /already/);
    for (const name of ['', 'Fetch', '1st', 'a b', 'a'.repeat(64)]) {
      assert.match(refuseName(draft, 0, name) ?? '', /lowercase/, name);
      assert.equal(renameTask(draft, 0, name), draft);
    }
    assert.equal(refuseName(draft, 0, 'fetch'), undefined);
  });

  it('removes a task together with its arrows', () => {
    const [left, ...others] = readTasks(removeTask(draft, 0)) ?? [];
    assert.deepEqual([left?.id, left?.dependsOn, others.length], ['extract', [], 0]);
  });

  it('knows which tasks cannot come first, also in a circle', () => {
    const chain = addTask(draft, extract, 'extract');
    assert.deepEqual([...descendantsOf(readTasks(chain) ?? [], 'fetch')], ['extract', 'extract-2']);
    const circle = changeTask(draft, 0, 'dependsOn', ['extract']);
    assert.deepEqual([...descendantsOf(readTasks(circle) ?? [], 'fetch')], ['extract', 'fetch']);
  });

  it('leaves a draft of another shape to the JSON view', () => {
    const good = { id: 'a', type: 'b' };
    assert.deepEqual(readTasks({}), []);
    for (const nodes of [
      'x',
      { 0: good },
      [good, null],
      [{ ...good, id: 1 }],
      [{ ...good, handlerVersion: '1' }],
      [{ ...good, dependsOn: [1] }],
      [{ ...good, dependsOn: 'a' }],
      [{ ...good, config: [] }],
      [{ ...good, retry: null }],
      Array.from({ length: 101 }, () => good),
    ]) {
      assert.equal(readTasks({ nodes }), undefined, JSON.stringify(nodes).slice(0, 60));
    }
  });

  it('finds the task that a problem is about', () => {
    assert.equal(taskOfPath('nodes[12].dependsOn[3]'), 12);
    assert.equal(taskOfPath('nodes'), undefined);
    assert.equal(taskOfPath('inputSchema.type'), undefined);
  });
});

describe('json', () => {
  it('compares without the order of fields, but with the order of lists', () => {
    assert.ok(
      sameJson({ a: [1, { b: null, c: 2 }], d: 'x' }, { d: 'x', a: [1, { c: 2, b: null }] }),
    );
    for (const [a, b] of [
      [
        [1, 2],
        [2, 1],
      ],
      [{ a: 1 }, { a: 1, b: 2 }],
      [{ a: undefined }, { b: undefined }],
      [{}, []],
      [1, '1'],
      [null, {}],
    ]) {
      assert.equal(sameJson(a, b), false, JSON.stringify([a, b]));
    }
  });

  it('treats a field called __proto__ as a field', () => {
    const source = readJsonObject('{"__proto__":{"a":1}}');
    assert.ok(source.ok);
    const changed = withField(source.value, 'b', 2);
    assert.equal(JSON.stringify(changed), '{"__proto__":{"a":1},"b":2}');
    assert.equal(JSON.stringify(withField({}, '__proto__', 1)), '{"__proto__":1}');
    assert.equal(Reflect.get(changed, 'a'), undefined);
  });

  it('reads objects only, and says what is wrong', () => {
    assert.deepEqual(readJsonObject('{"a":1}'), { ok: true, value: { a: 1 } });
    for (const text of ['', '{', '[]', 'null', '1']) {
      const read = readJsonObject(text);
      assert.ok(!read.ok && read.problem.length > 0, text);
    }
  });
});
