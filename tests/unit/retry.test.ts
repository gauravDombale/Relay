import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryConflicts } from '@relay/persistence';

const failure = (code: string) => Object.assign(new Error(code), { code });

test('deadlocks and serialization conflicts are tried three times, other errors once', async () => {
  for (const [code, expected] of [
    ['40P01', 3],
    ['40001', 3],
    ['55P03', 1],
    ['ECONNRESET', 1], // The commit may have succeeded, so repeating is the client's decision.
  ] as const) {
    let calls = 0;
    const work = () => {
      calls += 1;
      return Promise.reject(failure(code));
    };
    await assert.rejects(
      retryConflicts(work, () => 0),
      { code },
    );
    assert.equal(calls, expected, code);
  }
  let calls = 0;
  const recovers = () => {
    calls += 1;
    return calls < 3 ? Promise.reject(failure('40P01')) : Promise.resolve('done');
  };
  assert.equal(await retryConflicts(recovers, () => 0), 'done');
});
