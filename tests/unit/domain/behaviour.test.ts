import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fc from 'fast-check';
import {
  decideControl,
  decideRetry,
  isTerminalRun,
  isTerminalTask,
  nextRunState,
  nextTaskState,
  resolveInput,
  retryDelayMs,
  runEvents,
  runStates,
  taskEvents,
  taskStates,
  type FailureCode,
  type RetryPolicy,
} from '@relay/domain';

// Written from docs/low-level-design.md, not from the code, so a wrong edit to either fails.
const runEdges = new Set([
  'QUEUED TASK_CLAIMED RUNNING',
  'QUEUED PAUSE PAUSED',
  'QUEUED CANCEL CANCELLING',
  'RUNNING TASK_CLAIMED RUNNING',
  'RUNNING PAUSE PAUSED',
  'RUNNING CANCEL CANCELLING',
  'RUNNING ALL_TASKS_SUCCEEDED SUCCEEDED',
  'RUNNING ALL_TASKS_SETTLED_WITH_FAILURE FAILED',
  'PAUSED RESUME_STARTED RUNNING',
  'PAUSED RESUME_UNSTARTED QUEUED',
  'PAUSED CANCEL CANCELLING',
  'PAUSED ALL_TASKS_SUCCEEDED SUCCEEDED',
  'PAUSED ALL_TASKS_SETTLED_WITH_FAILURE FAILED',
  'CANCELLING ACTIVE_TASKS_SETTLED CANCELLED',
]);
const taskEdges = new Set([
  'BLOCKED PARENTS_SUCCEEDED READY',
  'BLOCKED PARENT_DID_NOT_SUCCEED SKIPPED',
  'BLOCKED CANCEL_PENDING CANCELLED',
  'READY CLAIM RUNNING',
  'READY CANCEL_PENDING CANCELLED',
  'RUNNING SUCCEED SUCCEEDED',
  'RUNNING FAIL_RETRYABLE RETRY_WAIT',
  'RUNNING FAIL_FINAL FAILED',
  'RUNNING SETTLE_WHILE_CANCELLING CANCELLED',
  'RETRY_WAIT RETRY_DUE READY',
  'RETRY_WAIT CANCEL_PENDING CANCELLED',
]);

function edges<S extends string, E extends string>(
  states: readonly S[],
  events: readonly E[],
  next: (state: S, event: E) => S | undefined,
): Set<string> {
  const found = new Set<string>();
  for (const state of states) {
    for (const event of events) {
      const to = next(state, event);
      if (to !== undefined) found.add(`${state} ${event} ${to}`);
    }
  }
  return found;
}

describe('state transitions', () => {
  it('match the design for all 56 run and 72 task combinations', () => {
    assert.equal(runStates.length * runEvents.length, 56);
    assert.equal(taskStates.length * taskEvents.length, 72);
    assert.deepEqual(edges(runStates, runEvents, nextRunState), runEdges);
    assert.deepEqual(edges(taskStates, taskEvents, nextTaskState), taskEdges);
  });

  it('never leave a terminal state', () => {
    assert.deepEqual(runStates.filter(isTerminalRun), ['SUCCEEDED', 'FAILED', 'CANCELLED']);
    assert.deepEqual(taskStates.filter(isTerminalTask), [
      'SUCCEEDED',
      'FAILED',
      'SKIPPED',
      'CANCELLED',
    ]);
  });

  it('follow the control table', () => {
    const table: Record<string, [string, string, string]> = {
      QUEUED: ['PAUSED', 'unchanged', 'CANCELLING'],
      RUNNING: ['PAUSED', 'unchanged', 'CANCELLING'],
      PAUSED: ['unchanged', 'RUNNING', 'CANCELLING'],
      CANCELLING: ['rejected', 'rejected', 'unchanged'],
      CANCELLED: ['rejected', 'rejected', 'unchanged'],
      SUCCEEDED: ['rejected', 'rejected', 'rejected'],
      FAILED: ['rejected', 'rejected', 'rejected'],
    };
    for (const state of runStates) {
      const actual = (['pause', 'resume', 'cancel'] as const).map((control) => {
        const decision = decideControl(state, control, true);
        return decision.kind === 'change' ? decision.to : decision.kind;
      });
      assert.deepEqual(actual, table[state], state);
    }
    assert.deepEqual(decideControl('PAUSED', 'resume', false), { kind: 'change', to: 'QUEUED' });
  });
});

describe('retries', () => {
  const policy: RetryPolicy = { maxAttempts: 3, baseDelayMs: 1_000, maxDelayMs: 5_000 };
  const highest = (): number => 0.999_999_999;

  it('back off exponentially up to the cap', () => {
    const delays = [1, 2, 3, 4, 5].map((n) =>
      retryDelayMs(policy, n, { code: 'TRANSIENT' }, highest),
    );
    assert.deepEqual(delays, [1_000, 2_000, 4_000, 5_000, 5_000]);
    assert.equal(
      retryDelayMs(policy, 5, { code: 'TRANSIENT' }, () => 0),
      0,
    );
  });

  it('always stay within bounds', async () => {
    await fc.assert(
      fc.property(
        fc.nat(3_600_000),
        fc.nat(3_600_000),
        fc.integer({ min: 1, max: 5 }),
        fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }),
        fc.option(fc.integer({ min: -5, max: 10_000_000 }), { nil: 0 }),
        (a, b, attempt, random, retryAfterMs) => {
          const limits = {
            maxAttempts: 5,
            baseDelayMs: Math.min(a, b),
            maxDelayMs: Math.max(a, b),
          };
          const failure = { code: 'RATE_LIMITED', retryAfterMs } as const;
          const delay = retryDelayMs(limits, attempt, failure, () => random);
          assert.ok(Number.isInteger(delay) && delay >= 0);
          assert.ok(delay <= Math.max(limits.maxDelayMs, 900_000));
          assert.ok(delay >= Math.min(Math.max(0, retryAfterMs), 900_000));
        },
      ),
    );
  });

  it('recover quickly from a lost worker', () => {
    const slow = { maxAttempts: 3, baseDelayMs: 60_000, maxDelayMs: 60_000 };
    assert.equal(retryDelayMs(slow, 1, { code: 'LEASE_EXPIRED' }, highest), 3_000);
  });

  it('follow the classification for every failure and effect class', () => {
    const codes: Record<FailureCode, boolean> = {
      TRANSIENT: true,
      RATE_LIMITED: true,
      TIMEOUT: true,
      LEASE_EXPIRED: true,
      PERMANENT: false,
      AUTH: false,
      VALIDATION: false,
      INPUT_TOO_LARGE: false,
      OUTPUT_TOO_LARGE: false,
      INPUT_REF_MISSING: false,
    };
    for (const [code, retryable] of Object.entries(codes) as [FailureCode, boolean][]) {
      for (const effect of ['PURE', 'IDEMPOTENT'] as const) {
        assert.equal(
          decideRetry(policy, effect, 1, { code }, highest).kind,
          retryable ? 'retry' : 'fail',
        );
        assert.deepEqual(decideRetry(policy, effect, 3, { code }, highest), { kind: 'fail', code });
      }
      assert.deepEqual(decideRetry(policy, 'NON_IDEMPOTENT', 1, { code }, highest), {
        kind: 'fail',
        code: retryable ? 'REVIEW_REQUIRED' : code,
      });
    }
    const safe = { code: 'TRANSIENT', effectNotPerformed: true } as const;
    assert.equal(decideRetry(policy, 'NON_IDEMPOTENT', 1, safe, highest).kind, 'retry');
  });
});

describe('resolving input', () => {
  const outputs = new Map([['a', { items: [{ id: 7 }], nothing: null }]]);
  const context = { runInput: { url: 'x' }, outputs };
  const ref = (path: (string | number)[], node?: string) => ({
    v: { $ref: node === undefined ? { from: 'run', path } : { from: 'node', node, path } },
  });

  it('follows paths into the run input and outputs', () => {
    assert.deepEqual(resolveInput({ ...ref(['url']), literal: [1] }, context), {
      ok: true,
      input: { v: 'x', literal: [1] },
    });
    assert.deepEqual(resolveInput(ref(['items', 0, 'id'], 'a'), context), {
      ok: true,
      input: { v: 7 },
    });
    assert.deepEqual(resolveInput(ref(['nothing'], 'a'), context), {
      ok: true,
      input: { v: null },
    });
    assert.deepEqual(resolveInput(ref([], 'a'), context), {
      ok: true,
      input: { v: outputs.get('a') },
    });
  });

  it('reports a missing value instead of guessing', () => {
    for (const mapping of [
      ref(['missing']),
      ref(['url', 'length']),
      ref(['items', 5], 'a'),
      ref(['items', 'length'], 'a'),
      ref(['toString'], 'a'),
      ref(['x'], 'unknown'),
      { v: { $ref: 'broken' } },
    ]) {
      assert.deepEqual(resolveInput(mapping, context), {
        ok: false,
        code: 'INPUT_REF_MISSING',
        field: 'v',
      });
    }
  });
});
