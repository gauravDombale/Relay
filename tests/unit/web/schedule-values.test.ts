import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeFiring, sameValues, type ScheduleValues } from '@relay/web/schedule-values';

const values: ScheduleValues = {
  name: 'Nightly',
  workflowId: 'w1',
  version: 2,
  cron: '30 9 * * mon-fri',
  timeZone: 'Europe/Berlin',
  misfire: 'FIRE_ONCE',
  overlap: 'SKIP',
  input: { size: 1, tags: ['a'] },
};

describe('a schedule', () => {
  it('knows its own values, also after the API has tidied them', () => {
    const sent = {
      ...values,
      cron: '  30  9 * *\tmon-fri ',
      timeZone: 'europe/berlin',
      input: { tags: ['a'], size: 1 },
    };
    assert.equal(sameValues(values, sent), true);
  });

  it('notices every other difference', () => {
    const changes: Partial<ScheduleValues>[] = [
      { name: 'nightly' },
      { workflowId: 'w2' },
      { version: 3 },
      { cron: '30 9 * * mon' },
      { timeZone: 'UTC' },
      { misfire: 'SKIP' },
      { overlap: 'ALLOW' },
      { input: { size: 1, tags: ['b'] } },
    ];
    assert.equal(changes.length, Object.keys(values).length);
    for (const change of changes) {
      assert.equal(sameValues(values, { ...values, ...change }), false, JSON.stringify(change));
    }
  });

  it('says what happened at a time, also for a reason that is new', () => {
    const told = (status: string, reason: string | null = null) =>
      describeFiring({ status, reason });
    assert.equal(told('STARTED'), 'Started a run');
    assert.match(told('PENDING'), /limit/);
    assert.equal(told('SKIPPED', 'OVERLAP'), 'Skipped: the previous run had not ended');
    assert.equal(told('SKIPPED', 'ECLIPSE'), 'Skipped: ECLIPSE');
    assert.equal(told('SKIPPED'), 'Skipped');
    assert.equal(told('LOST'), 'LOST');
  });
});
