import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  describeAction,
  describeActor,
  describeDetails,
  describeResource,
  resourcePath,
} from '@relay/web/audit';

describe('an entry of the audit log', () => {
  it('is told in words, and an unknown one keeps its name', () => {
    assert.equal(describeAction('run.cancel'), 'Cancel a run');
    assert.equal(describeResource('api_token'), 'API token');
    for (const name of ['run.teleport', 'constructor', '__proto__']) {
      assert.equal(describeAction(name), name);
      assert.equal(describeResource(name), name);
      assert.equal(resourcePath(name, 'x'), undefined);
    }
  });

  it('says who did it, and never passes a token off as a person', () => {
    const actor = (actorKind: string, actorId: string | null, actorName: string | null) =>
      describeActor({ actorKind, actorId, actorName });
    assert.equal(actor('user', 'u1', 'Ada'), 'Ada');
    assert.equal(actor('user', 'u1', null), 'u1, not a member now');
    assert.equal(actor('token', 't1', 'Ada'), 'API token Ada');
    assert.equal(actor('system', null, null), 'Relay');
  });

  it('shows its details and leads to what can be shown', () => {
    const details = { mode: 'FULL', version: 3, acknowledged: ['pay'] };
    assert.equal(describeDetails(details), 'mode: FULL, version: 3, acknowledged: ["pay"]');
    assert.equal(resourcePath('run', 'r1'), 'runs/r1');
    assert.equal(resourcePath('member', 'm1'), undefined);
    assert.equal(resourcePath('run', null), undefined);
  });
});
