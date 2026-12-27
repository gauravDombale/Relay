import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { longestDelayMs, poll, type PollOptions } from '@relay/web/poll';

/** Runs `poll` with scripted answers. An Error is thrown, anything else is returned. */
async function run(answers: unknown[], changes: Partial<PollOptions<unknown>> = {}) {
  const seen: { previous: unknown[]; data: unknown[]; errors: unknown[]; delays: number[] } = {
    previous: [],
    data: [],
    errors: [],
    delays: [],
  };
  const controller = new AbortController();
  await poll<unknown>({
    load: (previous) => {
      seen.previous.push(previous);
      const next = answers.shift();
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    },
    onData: (data) => seen.data.push(data),
    onError: (error) => seen.errors.push(error),
    isFinal: (data) => data === 'final',
    isTemporary: (error) => !(error instanceof RangeError),
    intervalMs: 1_000,
    sleep: (ms) => {
      seen.delays.push(ms);
      return Promise.resolve();
    },
    visible: () => Promise.resolve(),
    signal: controller.signal,
    ...changes,
  });
  return seen;
}

describe('poll', () => {
  it('hands each result to the next request and stops at the final one', async () => {
    const seen = await run(['one', 'two', 'final', 'never asked']);
    assert.deepEqual(seen.data, ['one', 'two', 'final']);
    assert.deepEqual(seen.previous, [undefined, 'one', 'two']);
    assert.deepEqual(seen.delays, [1_000, 1_000]);
  });

  it('waits longer after each failure, up to a limit, and keeps the last good result', async () => {
    const failures = Array.from({ length: 7 }, () => new Error('down'));
    const seen = await run(['one', ...failures, 'two', 'final']);
    assert.equal(seen.errors.length, 7);
    assert.equal(seen.previous.at(-2), 'one');
    assert.deepEqual(seen.delays, [
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      longestDelayMs,
      longestDelayMs,
      longestDelayMs,
      1_000,
    ]);
  });

  it('stops when asking again cannot help', async () => {
    const seen = await run([new RangeError('no access'), 'final']);
    assert.equal(seen.errors.length, 1);
    assert.deepEqual(seen.data, []);
  });

  it('reports nothing after the page has gone', async () => {
    const controller = new AbortController();
    const load = () => {
      controller.abort();
      return Promise.resolve('final');
    };
    const seen = await run([], { load, signal: controller.signal });
    assert.deepEqual(seen, { previous: [], data: [], errors: [], delays: [] });
  });

  it('does not ask while nobody can see the page', async () => {
    let shown = false;
    const seen = await run(['one', 'final'], {
      visible: () => {
        shown = true;
        return Promise.resolve();
      },
      onData: (data) => {
        assert.equal(shown, data === 'final');
      },
    });
    assert.equal(seen.previous.length, 2);
  });
});
