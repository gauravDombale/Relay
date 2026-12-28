import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import {
  findTimeZone,
  latestTime,
  nextTime,
  parseCron,
  planFiring,
  type Cron,
} from '@relay/domain';

const cron = (text: string): Cron => {
  const result = parseCron(text);
  assert.ok(result.ok, text);
  return result.value;
};
const utc = (text: string): number => Date.parse(`${text}Z`);
const iso = (time: number | undefined): string =>
  time === undefined ? 'never' : new Date(time).toISOString().slice(0, 16);
/** The next times after a moment, in UTC. */
function times(text: string, zone: string, after: string, count: number): string[] {
  const found: string[] = [];
  let at = utc(after);
  for (let index = 0; index < count; index += 1) {
    const next = nextTime(cron(text), zone, at);
    found.push(iso(next));
    if (next === undefined) break;
    at = next;
  }
  return found;
}

describe('reading a cron expression', () => {
  it('accepts lists, ranges, steps and names', () => {
    const cases: [string, string, string[]][] = [
      ['*/20 9 * * *', '2026-01-01T09:00', ['2026-01-01T09:20', '2026-01-01T09:40']],
      ['0 8-18/5 * * *', '2026-01-01T08:00', ['2026-01-01T13:00', '2026-01-01T18:00']],
      ['5,1 0 1 JAN,jul *', '2026-01-01T00:01', ['2026-01-01T00:05', '2026-07-01T00:01']],
      ['0 9 * * mon-fri', '2026-01-02T09:00', ['2026-01-05T09:00', '2026-01-06T09:00']],
      ['0 9 * * 6-7', '2026-01-02T09:00', ['2026-01-03T09:00', '2026-01-04T09:00']],
      ['0 9 * * 0', '2026-01-02T09:00', ['2026-01-04T09:00', '2026-01-11T09:00']],
      ['  0  0 29 2 * ', '2026-01-01T00:00', ['2028-02-29T00:00', '2032-02-29T00:00']],
      // Either day field is enough when both are given, and both are needed after a star.
      ['0 0 13 * fri', '2026-02-01T00:00', ['2026-02-06T00:00', '2026-02-13T00:00']],
      ['0 0 */2 * fri', '2026-02-01T00:00', ['2026-02-13T00:00', '2026-02-27T00:00']],
    ];
    for (const [text, after, expected] of cases) {
      assert.deepEqual(times(text, 'UTC', after, expected.length), expected, text);
    }
  });

  it('refuses everything else', () => {
    for (const text of [
      '',
      '* * * *',
      '* * * * * *',
      '@daily',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * 32 * *',
      '* * * 13 *',
      '* * * * 8',
      '5-1 * * * *',
      '*/0 * * * *',
      '5/10 * * * *',
      '1-2-3 * * * *',
      '*/2/2 * * * *',
      '1, * * * *',
      '-1 * * * *',
      '1.5 * * * *',
      '* * L * *',
      '* * * * mon#1',
      '* * ? * *',
      '\u0661 * * * *',
      '0 0 30 2 *',
      '0 0 31 4,6 *',
      `${'0,'.repeat(200)}0 * * * *`,
    ]) {
      assert.equal(parseCron(text).ok, false, text);
    }
  });

  it('accepts only named time zones', () => {
    assert.equal(findTimeZone('europe/berlin'), 'Europe/Berlin');
    assert.equal(findTimeZone('UTC'), 'UTC');
    for (const name of ['', '+02:00', 'Mars/Base', 'Europe/Berlin\0', '../etc', 'a'.repeat(65)]) {
      assert.equal(findTimeZone(name), undefined, name);
    }
  });
});

describe('when the clocks change', () => {
  // Berlin: 29 March 2026, 02:00 becomes 03:00 (01:00 UTC). 25 October, 03:00 becomes 02:00.
  it('a time that is skipped runs at the first moment after the gap, once', () => {
    assert.deepEqual(times('30 2 * * *', 'Europe/Berlin', '2026-03-27T12:00', 3), [
      '2026-03-28T01:30',
      '2026-03-29T01:00',
      '2026-03-30T00:30',
    ]);
    assert.deepEqual(times('0,30 2,3 * * *', 'Europe/Berlin', '2026-03-29T00:00', 2), [
      '2026-03-29T01:00',
      '2026-03-29T01:30',
    ]);
  });

  it('a time that happens twice runs the first time only', () => {
    assert.deepEqual(times('30 2 * * *', 'Europe/Berlin', '2026-10-24T12:00', 2), [
      '2026-10-25T00:30',
      '2026-10-26T01:30',
    ]);
    assert.deepEqual(times('30 1 * * *', 'America/New_York', '2026-11-01T00:00', 2), [
      '2026-11-01T05:30',
      '2026-11-02T06:30',
    ]);
  });

  it('works where the change is half an hour, at midnight, or a whole day', () => {
    // Lord Howe Island: 4 October 2026, 02:00 becomes 02:30.
    assert.deepEqual(times('15 2 * * *', 'Australia/Lord_Howe', '2026-10-03T00:00', 2), [
      '2026-10-03T15:30',
      '2026-10-04T15:15',
    ]);
    // Beirut: 29 March 2026, 00:00 becomes 01:00.
    assert.deepEqual(times('0 0 * * *', 'Asia/Beirut', '2026-03-28T00:00', 2), [
      '2026-03-28T22:00',
      '2026-03-29T21:00',
    ]);
    // Samoa had no 30 December 2011.
    assert.deepEqual(times('0 12 30,31 12 *', 'Pacific/Apia', '2011-12-29T00:00', 2), [
      '2011-12-30T10:00',
      '2011-12-30T22:00',
    ]);
  });
});

it('finds a time on the day that the clocks have just left', () => {
  // Newfoundland: 7 November 2010, 00:01 became 23:01 of the day before (02:31 UTC).
  const midnight = cron('0 0 * * *');
  const latest = latestTime(midnight, 'America/St_Johns', utc('2010-11-07T02:40'));
  assert.equal(iso(latest), '2010-11-07T02:30');
  assert.deepEqual(times('0 0 * * *', 'America/St_Johns', '2010-11-07T02:30', 1), [
    '2010-11-08T03:30',
  ]);
});

describe('any schedule', () => {
  const zones = ['UTC', 'Europe/Berlin', 'America/New_York', 'Australia/Lord_Howe', 'Asia/Beirut'];
  const list = (min: number, max: number) =>
    fc.oneof(
      fc.constant('*'),
      fc.integer({ min: 2, max: 20 }).map((step) => `*/${step}`),
      fc.uniqueArray(fc.integer({ min, max }), { minLength: 1, maxLength: 3 }).map(String),
    );
  const expression = fc
    .tuple(list(0, 59), list(0, 23), list(1, 28), fc.constant('*'), list(0, 6))
    .map((parts) => parts.join(' '));
  // Weeks around the changes in spring and autumn, where mistakes would be.
  const moment = fc
    .tuple(fc.constantFrom('2026-03-25', '2026-10-01', '2026-10-22', '2026-10-30'), fc.nat(14_000))
    .map(([day, minutes]) => utc(`${day}T00:00`) + minutes * 60_000 + 7_000);

  it('gives the same times as looking at every minute', async () => {
    const wall = new Map(
      zones.map((zone) => [
        zone,
        new Intl.DateTimeFormat('en-GB', {
          timeZone: zone,
          dateStyle: 'short',
          timeStyle: 'short',
          hourCycle: 'h23',
        }),
      ]),
    );
    await fc.assert(
      fc.property(expression, fc.constantFrom(...zones), moment, (text, zone, from) => {
        const parsed = cron(text);
        const format = wall.get(zone) ?? assert.fail();
        const start = Math.floor(from / 60_000) * 60_000;
        // Every minute of two days, and the local minutes that the clocks skip just before it.
        const seen = new Set<string>();
        const expected: number[] = [];
        const lookBack = 26 * 60;
        const matches = (local: Date) => {
          const day = parsed.days.has(local.getUTCDate());
          const weekday = parsed.weekdays.has(local.getUTCDay());
          return (
            parsed.minutes.includes(local.getUTCMinutes()) &&
            parsed.hours.includes(local.getUTCHours()) &&
            (parsed.eitherDay ? day || weekday : day && weekday)
          );
        };
        let previous: number | undefined;
        for (let index = -lookBack; index <= 2 * 24 * 60; index += 1) {
          const at = start + index * 60_000;
          const label = format.format(at);
          const [, d, m, y, time] = /^(\d+)\/(\d+)\/(\d+), (.+)$/.exec(label) ?? [];
          const local = utc(`${y ?? ''}-${m ?? ''}-${d ?? ''}T${time ?? ''}`);
          let due = !seen.has(label) && matches(new Date(local));
          if (previous !== undefined) {
            for (let gap = previous + 60_000; gap < local; gap += 60_000) {
              due ||= matches(new Date(gap));
            }
          }
          seen.add(label);
          previous = Math.max(previous ?? local, local);
          if (due && at > from) expected.push(at);
        }
        const end = start + 2 * 24 * 60 * 60_000;
        const found: number[] = [];
        for (let at = nextTime(parsed, zone, from); at !== undefined && at <= end;) {
          found.push(at);
          at = nextTime(parsed, zone, at);
        }
        assert.deepEqual(found.map(iso), expected.map(iso));
      }),
      { numRuns: 60 },
    );
  });

  it('finds the same times backwards', async () => {
    await fc.assert(
      fc.property(expression, fc.constantFrom(...zones), moment, (text, zone, at) => {
        const parsed = cron(text);
        const last = latestTime(parsed, zone, at) ?? assert.fail();
        const next = nextTime(parsed, zone, at) ?? assert.fail();
        assert.ok(last <= at && at < next);
        assert.equal(iso(nextTime(parsed, zone, last)), iso(next));
        assert.equal(iso(nextTime(parsed, zone, last - 1)), iso(last));
      }),
      { numRuns: 300 },
    );
  });
});

describe('planning a firing', () => {
  const plan = (misfire: 'FIRE_ONCE' | 'SKIP', dueAt: string, now: string) => {
    const schedule = { cron: cron('0 * * * *'), timeZone: 'UTC', misfire };
    const { fireAt, nextAt } = planFiring(schedule, utc(dueAt), utc(now)) ?? assert.fail();
    return [iso(fireAt), iso(nextAt)];
  };

  it('fires a time that is only a little late, whatever the policy', () => {
    for (const misfire of ['FIRE_ONCE', 'SKIP'] as const) {
      assert.deepEqual(plan(misfire, '2026-01-01T10:00', '2026-01-01T10:00:59'), [
        '2026-01-01T10:00',
        '2026-01-01T11:00',
      ]);
    }
  });

  it('after a downtime, runs the latest missed time once, or none', () => {
    const [due, now, next] = ['2026-01-01T10:00', '2026-01-03T15:30', '2026-01-03T16:00'];
    assert.deepEqual(plan('FIRE_ONCE', due, now), ['2026-01-03T15:00', next]);
    assert.deepEqual(plan('SKIP', due, now), ['never', next]);
    // Back just after a full hour: that one is on time, and only the others were missed.
    assert.deepEqual(plan('SKIP', due, '2026-01-03T15:00:20'), ['2026-01-03T15:00', next]);
  });
});
