import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fitsForm, readFields } from '@relay/web/schema-form';

const schema = {
  type: 'object',
  required: ['url'],
  properties: {
    url: { type: 'string', title: 'Address', description: 'Where to look' },
    depth: { type: 'integer', minimum: 1, maximum: 5 },
    mode: { type: 'string', enum: ['fast', 'full'] },
    dry: { type: 'boolean' },
    tags: { type: 'array', items: { type: 'string' } },
  },
};

describe('a form from a schema', () => {
  it('has an input for every property', () => {
    const fields = readFields(schema);
    assert.deepEqual(
      fields?.map(({ name, label, kind, required }) => [name, label, kind, required]),
      [
        ['url', 'Address', 'text', true],
        ['depth', 'depth', 'integer', false],
        ['mode', 'mode', 'choice', false],
        ['dry', 'dry', 'boolean', false],
        ['tags', 'tags', 'json', false],
      ],
    );
    assert.partialDeepStrictEqual(fields[1], { minimum: 1, maximum: 5 });
    assert.deepEqual(fields[2]?.choices, ['fast', 'full']);
  });

  it('is not made when the schema does not name the fields', () => {
    const many = Array.from({ length: 51 }, (_, index) => [`f${index}`, { type: 'string' }]);
    const properties = Object.fromEntries(many) as object;
    for (const other of [
      undefined,
      'x',
      {},
      { type: 'object' },
      { properties: {} },
      { properties },
    ])
      assert.equal(readFields(other), undefined);
  });

  it('is not used for a value that it would show wrongly or in part', () => {
    const fields = readFields(schema) ?? [];
    assert.ok(fitsForm(fields, {}));
    assert.ok(fitsForm(fields, { url: 'a', depth: 2, mode: 'full', dry: false, tags: ['x'] }));
    for (const value of [
      { other: 1 },
      { url: 5 },
      { url: '' },
      { url: 'two\nlines' },
      { depth: '2' },
      { mode: 'slow' },
      { dry: 'yes' },
      { tags: 'x' },
      { depth: { $ref: {} } },
    ]) {
      assert.equal(fitsForm(fields, value), false, JSON.stringify(value));
    }
  });
});
