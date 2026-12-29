import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApiError, isTemporary } from '@relay/web/client';
import { describeFailure } from '@relay/web/failure';

describe('a failure', () => {
  it('promises to try again exactly when the page does', () => {
    for (let status = 400; status < 600; status += 1) {
      const { again } = describeFailure(status, true);
      assert.equal(again, isTemporary(new ApiError(status, {})), String(status));
    }
    assert.equal(describeFailure(undefined, true).again, isTemporary(new TypeError('network')));
  });

  it('blames the connection only if no usable answer came', () => {
    assert.equal(describeFailure(undefined, false).title, 'You are offline.');
    assert.equal(describeFailure(undefined, true).title, 'Relay does not answer.');
    assert.equal(describeFailure(404, false).title, 'Not found.');
    assert.equal(describeFailure(429, false).title, 'Too many requests.');
  });
});
