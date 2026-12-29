import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readSearch, toQuery, writeSearch } from '@relay/web/run-search';

const workflow = '0198c1de-0000-7000-8000-000000000001';
const zone = process.env['TZ'];

afterEach(() => {
  if (zone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = zone;
});

describe('the search for runs in an address', () => {
  it('is read back as it was written', () => {
    const search = { status: 'OPEN', workflow, from: '2026-02-28', to: '2026-03-01' } as const;
    const written = writeSearch(search, 'a+b=');
    const query = new URLSearchParams(written);
    assert.equal(query.get('cursor'), 'a+b=');
    assert.deepEqual(readSearch(Object.fromEntries(query)), search);
    assert.equal(writeSearch({}), '');
  });

  it('leaves out what it does not understand', () => {
    const wrong = { status: 'open', workflow: '../x', from: '2026-02-30', to: ['2026-01-01'] };
    assert.deepEqual(readSearch(wrong), {});
    for (const from of ['', '1999-12-31', '2100-01-01', '2026-1-1', '2026-13-01']) {
      assert.deepEqual(readSearch({ from }), {}, from);
    }
  });

  it('means whole days where the reader is', () => {
    const day = (from: string, to = from) => {
      const { createdFrom, createdBefore } = toQuery({ from, to });
      return [createdFrom, createdBefore];
    };
    process.env['TZ'] = 'Asia/Kolkata';
    assert.deepEqual(day('2026-12-31'), ['2026-12-30T18:30:00.000Z', '2026-12-31T18:30:00.000Z']);
    process.env['TZ'] = 'Europe/Berlin';
    // The clocks go forward, so this day has 23 hours.
    assert.deepEqual(day('2026-03-29'), ['2026-03-28T23:00:00.000Z', '2026-03-29T22:00:00.000Z']);
    process.env['TZ'] = 'UTC';
    assert.deepEqual(day('2026-02-01', '2026-02-28'), [
      '2026-02-01T00:00:00.000Z',
      '2026-03-01T00:00:00.000Z',
    ]);
    assert.deepEqual(toQuery({ status: 'FAILED', workflow }), {
      status: 'FAILED',
      workflowId: workflow,
    });
  });
});
