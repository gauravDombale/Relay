import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeEvent, type RunEvent } from '@relay/web/events';
import { buildLanes, place } from '@relay/web/timeline';

const start = Date.UTC(2026, 0, 1);
let seq = 0;
/** An event `at` milliseconds after the run was accepted. */
function event(at: number, type: string, payload: Record<string, unknown> = {}): RunEvent {
  seq += 1;
  const time = new Date(start + at).toISOString().replace('Z', '000Z');
  return { seq: String(seq), type, payload, at: time };
}
const task = (id: string, state = 'SUCCEEDED') => ({ id, nodeId: `node-${id}`, state });
const of = (taskId: string, more: Record<string, unknown> = {}) => ({
  taskId,
  nodeId: `node-${taskId}`,
  ...more,
});

describe('buildLanes', () => {
  it('shows a lost worker, the wait and the attempt that recovered', () => {
    const lanes = buildLanes(
      [task('a'), task('b')],
      [
        event(0, 'RUN_CREATED'),
        event(100, 'RUN_STARTED'),
        event(100, 'TASK_STARTED', of('a', { attempt: 1, workerId: 'w1' })),
        event(3_000, 'TASK_RETRY_SCHEDULED', of('a', { attempt: 1, outcome: 'LEASE_EXPIRED' })),
        event(3_500, 'TASK_READY', of('a')),
        event(3_600, 'TASK_STARTED', of('a', { attempt: 2, workerId: 'w2' })),
        event(5_000, 'TASK_SUCCEEDED', of('a', { attempt: 2, outcome: 'SUCCEEDED' })),
        event(5_000, 'TASK_READY', of('b')),
        event(5_200, 'TASK_STARTED', of('b', { attempt: 1, workerId: 'w2' })),
      ],
    );
    const attempt = (number: number, from: number, to: number | null, outcome: string) => ({
      number,
      workerId: number === 1 && from === 100 ? 'w1' : 'w2',
      start: start + from,
      end: to === null ? null : start + to,
      outcome,
      code: undefined,
    });
    assert.deepEqual(lanes, [
      {
        taskId: 'a',
        nodeId: 'node-a',
        attempts: [attempt(1, 100, 3_000, 'LEASE_EXPIRED'), attempt(2, 3_600, 5_000, 'SUCCEEDED')],
        waits: [
          { start, end: start + 100 },
          { start: start + 3_000, end: start + 3_600 },
        ],
      },
      {
        taskId: 'b',
        nodeId: 'node-b',
        attempts: [attempt(1, 5_200, null, 'RUNNING')],
        waits: [{ start: start + 5_000, end: start + 5_200 }],
      },
    ]);
  });

  it('shows no attempts for a task that never started', () => {
    const lanes = buildLanes(
      [task('first', 'READY'), task('later', 'BLOCKED'), task('skipped', 'SKIPPED')],
      [event(0, 'RUN_CREATED'), event(50, 'TASK_SKIPPED', of('skipped'))],
    );
    assert.deepEqual(
      lanes.map(({ attempts, waits }) => [attempts, waits]),
      [
        [[], [{ start, end: null }]],
        [[], []],
        [[], []],
      ],
    );
  });

  it('shows neither an attempt nor a wait for a task kept from an earlier run', () => {
    const lanes = buildLanes(
      [task('kept'), task('next', 'READY')],
      [event(0, 'RUN_CREATED', { mode: 'FROM_FAILED' }), event(0, 'TASK_IMPORTED', of('kept'))],
    );
    assert.deepEqual(
      lanes.map(({ attempts, waits }) => [attempts, waits]),
      [
        [[], []],
        [[], [{ start, end: null }]],
      ],
    );
  });

  it('ends the wait of a retry when the run is cancelled', () => {
    const [lane] = buildLanes(
      [task('a', 'CANCELLED')],
      [
        event(0, 'RUN_CREATED'),
        event(10, 'TASK_STARTED', of('a', { attempt: 1 })),
        event(20, 'TASK_RETRY_SCHEDULED', of('a', { outcome: 'FAILED', code: 'TRANSIENT' })),
        event(40, 'TASK_CANCELLED', of('a')),
      ],
    );
    assert.deepEqual(lane?.waits.at(-1), { start: start + 20, end: start + 40 });
    assert.deepEqual([lane.attempts[0]?.outcome, lane.attempts[0]?.code], ['FAILED', 'TRANSIENT']);
  });
});

describe('place', () => {
  it('keeps every piece inside the plot', () => {
    assert.deepEqual(place({ start: 25, end: 75 }, 0, 100), { left: 25, width: 50 });
    assert.deepEqual(place({ start: 25, end: null }, 0, 100), { left: 25, width: 75 });
    assert.deepEqual(place({ start: -50, end: 500 }, 0, 100), { left: 0, width: 100 });
    assert.deepEqual(place({ start: 5, end: 5 }, 5, 5), { left: 0, width: 0 });
  });
});

describe('describeEvent', () => {
  it('says plainly what happened', () => {
    const worker = 'aaaaaaaa-0000-4000-8000-000000000000';
    const cases: [RunEvent, string][] = [
      [event(0, 'RUN_CREATED', { total: 4 }), 'Run accepted'],
      [
        event(0, 'RUN_CREATED', { mode: 'FULL' }),
        'Run accepted, to repeat an earlier run from the start',
      ],
      [
        event(0, 'RUN_CREATED', { mode: 'FROM_FAILED' }),
        'Run accepted, to run what did not succeed in an earlier run',
      ],
      [
        event(0, 'TASK_IMPORTED', of('a')),
        'node-a: already succeeded in the earlier run, so its output is used again',
      ],
      [
        event(0, 'TASK_STARTED', of('a', { attempt: 2, workerId: worker })),
        'node-a: attempt 2 started on worker aaaaaaaa',
      ],
      [
        event(
          0,
          'TASK_RETRY_SCHEDULED',
          of('a', { attempt: 1, outcome: 'LEASE_EXPIRED', delayMs: 500 }),
        ),
        'node-a: attempt 1 was lost: its worker stopped renewing its lease. Next attempt due in 0.5 s',
      ],
      [
        event(
          0,
          'TASK_FAILED',
          of('a', { attempt: 3, outcome: 'FAILED', code: 'REVIEW_REQUIRED' }),
        ),
        'node-a: attempt 3 failed (REVIEW_REQUIRED). No attempts follow',
      ],
    ];
    for (const [given, expected] of cases) assert.equal(describeEvent(given), expected);
  });

  it('survives events and payloads it does not know', () => {
    assert.equal(describeEvent(event(0, 'RUN_TELEPORTED')), 'RUN_TELEPORTED');
    assert.equal(describeEvent(event(0, 'TASK_PAINTED', of('a'))), 'node-a: TASK_PAINTED');
    assert.equal(
      describeEvent(event(0, 'TASK_STARTED', { taskId: 'x', attempt: 'two', nodeId: 7 })),
      'x: attempt ? started',
    );
  });
});
