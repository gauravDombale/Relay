import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import {
  checkRunInput,
  compileWorkflow,
  type HandlerCatalog,
  type HandlerInfo,
  type ValueSchema,
} from '@relay/domain';

const work: HandlerInfo = {
  effectClass: 'PURE',
  configSchema: {
    type: 'object',
    properties: { size: { type: 'integer', minimum: 1 } },
    additionalProperties: false,
  },
};
const handlers: HandlerCatalog = {
  find: (type, version) => (type === 'demo.work' && version === 1 ? work : undefined),
};

type Fields = Record<string, unknown>;
const node = (id: string, dependsOn: string[] = [], extra: Fields = {}): Fields => ({
  id,
  type: 'demo.work',
  handlerVersion: 1,
  dependsOn,
  ...extra,
});
const workflow = (nodes: unknown, extra: Fields = {}): Fields => ({
  schemaVersion: 1,
  nodes,
  ...extra,
});
const compile = (input: unknown) => compileWorkflow(input, handlers);
const codes = (input: unknown): string[] => {
  const result = compile(input);
  return result.ok ? [] : [...new Set(result.problems.map((problem) => problem.code))];
};
const name = (index: number): string => `n${index}`;
const chain = (length: number) =>
  Array.from({ length }, (_, i) => node(name(i), i === 0 ? [] : [name(i - 1)]));

/** Random graphs whose edges always point from a later node to an earlier one. */
const acyclic = fc
  .integer({ min: 1, max: 25 })
  .chain((size) =>
    fc
      .tuple(
        ...Array.from({ length: size }, (_, i) =>
          fc.subarray(Array.from({ length: i }, (_, j) => j)),
        ),
      )
      .map((parents) => parents.map((list, i) => node(name(i), list.map(name)))),
  );

describe('compiling a valid workflow', () => {
  it('keeps a limit for the run, and leaves it out when there is none', () => {
    const limited = compile(workflow([node('a')], { maxActiveTasks: 3 }));
    assert.ok(limited.ok);
    assert.equal(limited.value.maxActiveTasks, 3);
    const free = compile(workflow([node('a')]));
    assert.ok(free.ok);
    assert.ok(!('maxActiveTasks' in free.value), 'otherwise its content hash would change');
    for (const value of [0, 101, 1.5, '3', null]) {
      assert.deepEqual(codes(workflow([node('a')], { maxActiveTasks: value })), [
        'INVALID_DEFINITION',
      ]);
    }
  });

  it('fills in defaults and records the effect class', () => {
    const result = compile(workflow([node('a')]));
    assert.ok(result.ok);
    assert.equal(result.value.runTimeoutMs, 86_400_000);
    assert.deepEqual(result.value.nodes[0], {
      id: 'a',
      type: 'demo.work',
      handlerVersion: 1,
      dependsOn: [],
      config: {},
      input: {},
      timeoutMs: 60_000,
      retry: { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 60_000 },
      effectClass: 'PURE',
    });
  });

  it('accepts any acyclic graph, in any order', async () => {
    await fc.assert(
      fc.property(
        acyclic.chain((nodes) => fc.shuffledSubarray(nodes, { minLength: nodes.length })),
        (nodes) => {
          assert.deepEqual(codes(workflow(nodes)), []);
        },
      ),
    );
  });

  it('is stable: compiling its own output changes nothing', async () => {
    await fc.assert(
      fc.property(acyclic, (nodes) => {
        const first = compile(workflow(nodes));
        assert.ok(first.ok);
        const stripped = first.value.nodes.map((compiled) =>
          Object.fromEntries(Object.entries(compiled).filter(([key]) => key !== 'effectClass')),
        );
        assert.deepEqual(compile({ ...first.value, nodes: stripped }), first);
      }),
    );
  });
});

describe('graph rules', () => {
  it('reject every graph that contains a cycle', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 40 }), fc.nat(), fc.nat(), (size, a, b) => {
        const nodes = chain(size);
        const from = Math.min(a % size, b % size);
        const to = Math.max(a % size, b % size);
        const target = nodes[from];
        assert.ok(target);
        target['dependsOn'] = [...(from === 0 ? [] : [name(from - 1)]), name(to)];
        assert.deepEqual(codes(workflow(nodes)), ['GRAPH_CYCLE']);
      }),
    );
  });

  it('reject duplicate, missing and repeated names', () => {
    assert.deepEqual(codes(workflow([node('a'), node('a')])), ['DUPLICATE_NODE']);
    assert.deepEqual(codes(workflow([node('a', ['b'])])), ['UNKNOWN_DEPENDENCY']);
    assert.deepEqual(codes(workflow([node('a'), node('b', ['a', 'a'])])), ['DUPLICATE_DEPENDENCY']);
  });

  it('apply at exactly the documented limits', () => {
    const wide = (size: number) => Array.from({ length: size }, (_, i) => node(name(i)));
    assert.deepEqual(codes(workflow(wide(100))), []);
    assert.deepEqual(codes(workflow(wide(101))), ['LIMIT_EXCEEDED']);
    assert.deepEqual(codes(workflow(chain(50))), []);
    assert.deepEqual(codes(workflow(chain(51))), ['LIMIT_EXCEEDED']);
    // 20 roots with 25 children each is 500 edges.
    const roots = Array.from({ length: 20 }, (_, i) => name(i));
    const dense = [
      ...roots.map((id) => node(id)),
      ...Array.from({ length: 25 }, (_, i) => node(`c${i}`, roots)),
    ];
    assert.deepEqual(codes(workflow(dense)), []);
    assert.deepEqual(codes(workflow([...dense, node('extra', ['n0'])])), ['LIMIT_EXCEEDED']);
    assert.deepEqual(codes(workflow([])), ['INVALID_DEFINITION']);
  });
});

describe('node rules', () => {
  const invalid: [string, unknown, string][] = [
    ['unknown handler', node('a', [], { type: 'demo.other' }), 'UNKNOWN_HANDLER'],
    ['unknown handler version', node('a', [], { handlerVersion: 2 }), 'UNKNOWN_HANDLER'],
    ['invalid config', node('a', [], { config: { size: 0 } }), 'INVALID_CONFIG'],
    ['unknown config field', node('a', [], { config: { other: 1 } }), 'INVALID_CONFIG'],
    ['unknown field', node('a', [], { command: 'rm' }), 'INVALID_DEFINITION'],
    ['bad ID', node('A b'), 'INVALID_DEFINITION'],
    ['non-text dependency', { ...node('a'), dependsOn: [1] }, 'INVALID_DEFINITION'],
    ['timeout too short', node('a', [], { timeoutMs: 99 }), 'INVALID_DEFINITION'],
    ['timeout too long', node('a', [], { timeoutMs: 900_001 }), 'INVALID_DEFINITION'],
    ['fractional timeout', node('a', [], { timeoutMs: 100.5 }), 'INVALID_DEFINITION'],
    ['too many attempts', node('a', [], { retry: { maxAttempts: 6 } }), 'INVALID_DEFINITION'],
    ['no attempts', node('a', [], { retry: { maxAttempts: 0 } }), 'INVALID_DEFINITION'],
    [
      'base delay above the maximum',
      node('a', [], { retry: { baseDelayMs: 10, maxDelayMs: 5 } }),
      'INVALID_DEFINITION',
    ],
    ['config that is not an object', node('a', [], { config: [] }), 'INVALID_DEFINITION'],
    ['node that is not an object', 'a', 'INVALID_DEFINITION'],
  ];
  for (const [label, value, code] of invalid) {
    it(`reject: ${label}`, () => {
      assert.deepEqual(codes(workflow([value])), [code]);
    });
  }

  it('report where the problem is', () => {
    const result = compile(workflow([node('a'), node('b', ['a'], { timeoutMs: 1 })]));
    assert.ok(!result.ok);
    assert.equal(result.problems[0]?.path, 'nodes[1].timeoutMs');
  });
});

describe('references', () => {
  const withRef = (ref: unknown) =>
    codes(
      workflow([
        node('a'),
        node('b', ['a']),
        node('other'),
        node('c', ['b'], { input: { v: ref } }),
      ]),
    );
  const from = (id: string, path: unknown[] = []) => ({ $ref: { from: 'node', node: id, path } });

  it('may name the run input and any earlier prerequisite', () => {
    assert.deepEqual(withRef({ $ref: { from: 'run', path: ['url', 0] } }), []);
    assert.deepEqual(withRef(from('b', ['x'])), []);
    assert.deepEqual(withRef(from('a', ['x'])), []);
    assert.deepEqual(withRef({ plain: ['literal'] }), []);
  });

  const rejected: [string, unknown][] = [
    ['a node that is not a prerequisite', from('other')],
    ['itself', from('c')],
    ['a missing node', from('nope')],
    ['the prototype', from('a', ['__proto__'])],
    ['the constructor', from('a', ['constructor', 'prototype'])],
    ['a negative index', from('a', [-1])],
    ['an empty segment', from('a', [''])],
    [
      'too long a path',
      from(
        'a',
        Array.from({ length: 11 }, () => 'x'),
      ),
    ],
    ['another run', { $ref: { from: 'run', path: [], runId: 'x' } }],
    ['extra keys', { ...from('a'), extra: 1 }],
    ['an unknown source', { $ref: { from: 'env', path: ['SECRET'] } }],
    ['an expression', { $ref: 'a.b' }],
    ['a nested reference', { deep: [from('a')] }],
  ];
  for (const [label, ref] of rejected) {
    it(`reject ${label}`, () => {
      assert.deepEqual(withRef(ref), ['INVALID_REFERENCE']);
    });
  }
});

describe('hostile input', () => {
  it('never throws, whatever is submitted', async () => {
    await fc.assert(
      fc.property(
        fc.anything({ withBigInt: true, withDate: true, withNullPrototype: true }),
        (value) => {
          assert.equal(compile(value).ok, false);
          assert.doesNotThrow(() => compile(workflow([node('a', [], { input: { v: value } })])));
        },
      ),
    );
  });

  it('is rejected when PostgreSQL could not store it unchanged', () => {
    const cases = [
      '\0',
      '\ud800',
      NaN,
      Infinity,
      undefined,
      JSON.parse('{"__proto__": 1}'),
    ] as unknown[];
    for (const value of cases) {
      assert.deepEqual(codes(workflow([node('a', [], { input: { v: value } })])), [
        'INVALID_DEFINITION',
      ]);
    }
    let deep: unknown = 1;
    for (let i = 0; i < 10_000; i += 1) deep = [deep];
    assert.deepEqual(codes(deep), ['INVALID_DEFINITION']);
  });

  it('cannot cause a very large error response', () => {
    const long = 'k'.repeat(100_000);
    const result = compile(workflow(Array.from({ length: 100 }, () => ({ [long]: 1, id: long }))));
    assert.ok(!result.ok);
    assert.ok(JSON.stringify(result.problems).length < 50_000);
  });
});

describe('input schemas', () => {
  const schemaCodes = (inputSchema: unknown) => codes(workflow([node('a')], { inputSchema }));

  it('accept the supported subset and reject the rest', () => {
    assert.deepEqual(
      schemaCodes({
        type: 'object',
        properties: { a: { type: 'array', items: { type: 'null' } } },
      }),
      [],
    );
    for (const schema of [
      { type: 'string' },
      { type: 'object', $ref: '#/x' },
      { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } },
      { type: 'object', properties: { a: { type: 'string', enum: [1] } } },
      { type: 'object', properties: { a: { type: 'string', maxLength: -1 } } },
      { type: 'object', properties: [] },
      { type: 'object', required: [1] },
      { type: 'toString' },
      { type: ['object'] },
      {},
      null,
    ]) {
      assert.deepEqual(schemaCodes(schema), ['INVALID_SCHEMA'], JSON.stringify(schema));
    }
    let deep: Fields = { type: 'null' };
    for (let i = 0; i < 12; i += 1) deep = { type: 'object', properties: { x: deep } };
    assert.deepEqual(schemaCodes(deep), ['INVALID_SCHEMA']);
  });

  it('check run input', () => {
    const schema: ValueSchema = {
      type: 'object',
      required: ['url'],
      additionalProperties: false,
      properties: {
        url: { type: 'string', minLength: 3, maxLength: 5 },
        size: { type: 'integer', minimum: 1, maximum: 3, enum: [1, 3] },
        tags: {
          type: 'array',
          minItems: 1,
          maxItems: 2,
          items: { type: 'string', enum: ['a', 'b'] },
        },
        on: { type: 'boolean' },
        none: { type: 'null' },
        rate: { type: 'number' },
      },
    };
    const valid = { url: 'abc', size: 3, tags: ['a'], on: true, none: null, rate: 0.5 };
    assert.deepEqual(checkRunInput(schema, valid), { ok: true, value: valid });
    const cases: [unknown, string][] = [
      [{}, 'input.url'],
      [{ url: 'ab' }, 'input.url'],
      [{ url: 'abcdef' }, 'input.url'],
      [{ url: 'abc', size: 0 }, 'input.size'],
      [{ url: 'abc', size: 4 }, 'input.size'],
      [{ url: 'abc', size: 2 }, 'input.size'],
      [{ url: 'abc', size: 1.5 }, 'input.size'],
      [{ url: 'abc', tags: [] }, 'input.tags'],
      [{ url: 'abc', tags: ['a', 'a', 'a'] }, 'input.tags'],
      [{ url: 'abc', tags: ['c'] }, 'input.tags[0]'],
      [{ url: 'abc', on: 'true' }, 'input.on'],
      [{ url: 'abc', none: 0 }, 'input.none'],
      [{ url: 'abc', extra: 1 }, 'input.extra'],
      [{ url: 'abc', toString: 1 }, 'input.toString'],
      [[], 'input'],
      ['\0', 'input'],
    ];
    for (const [input, path] of cases) {
      const result = checkRunInput(schema, input);
      assert.ok(!result.ok, JSON.stringify(input));
      assert.equal(result.problems[0]?.path, path);
    }
  });
});
