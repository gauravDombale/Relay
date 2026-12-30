import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { ClaimedTask, Completion } from '@relay/application';
import {
  isTerminalRun,
  isTerminalTask,
  nextRunState,
  nextTaskState,
  runEvents,
  runStates,
  taskEvents,
  taskStates,
  type RunEvent,
  type RunState,
  type TaskEvent,
  type TaskState,
} from '@relay/domain';
import { createRecoveryQueue } from '@relay/persistence';
import { TestEngine, type TestTenant } from '../support/engine.ts';

// The TypeScript transition tables are the specification. This test puts real rows into every
// state, runs the SQL that stands for each event, and compares where they end up.

const worker = randomUUID();
let engine: TestEngine;
let tenant: TestTenant;
before(async () => {
  engine = await TestEngine.start();
  tenant = await engine.tenant();
});
after(async () => {
  await engine.stop();
});
beforeEach(async () => {
  await engine.hideOldWork();
});

const error = { code: 'TRANSIENT', message: 'x' } as const;
const completions = {
  SUCCEED: { next: 'SUCCEEDED', output: {} },
  FAIL_RETRYABLE: { next: 'RETRY_WAIT', delayMs: 1_000, error },
  FAIL_FINAL: { next: 'FAILED', error },
} as const satisfies Record<string, Completion>;

const admin = (text: string, values: unknown[]) => engine.api.database.admin(text, values);

/** Puts a task into a state, with the fields that the state requires. */
async function forceTask(run: string, node: string, state: TaskState): Promise<void> {
  await admin(
    `UPDATE relay.task_runs SET state = $3,
       pending_parents = CASE WHEN $3 = 'BLOCKED' THEN 1 ELSE 0 END,
       attempt_count = 1, fence = 1,
       lease_owner = CASE WHEN $3 = 'RUNNING' THEN $4::uuid END,
       lease_expires_at = CASE WHEN $3 = 'RUNNING' THEN now() + interval '1 minute' END,
       attempt_deadline = CASE WHEN $3 = 'RUNNING' THEN now() + interval '1 minute' END,
       finished_at = CASE WHEN $5 THEN now() END
     WHERE run_id = $1 AND node_id = $2`,
    [run, node, state, worker, isTerminalTask(state)],
  );
  await admin(
    `INSERT INTO relay.task_attempts
       (tenant_id, task_id, attempt_no, run_id, fence, worker_id, started_at)
     SELECT tenant_id, id, 1, run_id, 1, $3, now() FROM relay.task_runs
     WHERE run_id = $1 AND node_id = $2 ON CONFLICT DO NOTHING`,
    [run, node, worker],
  );
}

/** Makes the counters agree with the forced rows, and sets the run's status. */
async function forceRun(run: string, status: RunState): Promise<void> {
  await admin(
    `UPDATE relay.workflow_runs r SET status = $2, active = k.active, ready = k.ready,
       unfinished = CASE WHEN $3 THEN 0 ELSE k.unfinished END, succeeded = 0, failed = 0,
       finished_at = CASE WHEN $3 THEN now() END
     FROM (SELECT count(*) FILTER (WHERE state = 'RUNNING') * (NOT $3)::integer AS active,
         count(*) FILTER (WHERE state = 'READY') * (NOT $3)::integer AS ready,
         count(*) FILTER (WHERE finished_at IS NULL) AS unfinished
       FROM relay.task_runs WHERE run_id = $1) k
     WHERE r.id = $1`,
    [run, status, isTerminalRun(status)],
  );
  await admin(
    'UPDATE relay.tenant_runtime SET active_tasks = 10, ready_tasks = 10 WHERE tenant_id = $1',
    [tenant.id],
  );
}

async function claimedAs(run: string, node: string): Promise<ClaimedTask> {
  const task = await admin('SELECT id FROM relay.task_runs WHERE run_id = $1 AND node_id = $2', [
    run,
    node,
  ]);
  return {
    tenantId: tenant.id,
    runId: run,
    taskId: String(task.rows[0]?.['id']),
    nodeId: node,
    handlerType: 'demo.extract',
    handlerVersion: 1,
    effectClass: 'PURE',
    attempt: 1,
    fence: '1',
    leaseMs: 0,
    deadlineMs: 0,
    trace: null,
    waitedMs: 0,
  };
}
const complete = async (run: string, node: string, completion: Completion) => {
  await engine.queue.complete(worker, await claimedAs(run, node), completion);
};

describe('SQL and TypeScript agree about tasks', () => {
  // 'last' keeps the run open. 'parent' is running, and 'task' is the one being tested.
  const nodes = [
    { id: 'parent' },
    { id: 'task', dependsOn: ['parent'] },
    { id: 'last', dependsOn: ['task'] },
  ];
  type Operation = (run: string) => Promise<void>;
  const operations: Record<TaskEvent, Operation> = {
    CLAIM: async () => {
      await engine.claim(worker);
    },
    SUCCEED: (run) => complete(run, 'task', completions.SUCCEED),
    FAIL_RETRYABLE: (run) => complete(run, 'task', completions.FAIL_RETRYABLE),
    FAIL_FINAL: (run) => complete(run, 'task', completions.FAIL_FINAL),
    SETTLE_WHILE_CANCELLING: async (run) => {
      await forceRun(run, 'CANCELLING');
      await complete(run, 'task', completions.SUCCEED);
    },
    RETRY_DUE: async () => {
      await createRecoveryQueue(engine.schedulerPool).promoteRetries(tenant.id, 100);
    },
    CANCEL_PENDING: async (run) => {
      assert.equal((await engine.cancel(tenant, run)).status, 200);
    },
    PARENTS_SUCCEEDED: (run) => complete(run, 'parent', completions.SUCCEED),
    PARENT_DID_NOT_SUCCEED: (run) => complete(run, 'parent', completions.FAIL_FINAL),
  };

  it('every event is tested', () => {
    assert.deepEqual(Object.keys(operations).sort(), [...taskEvents].sort());
  });

  for (const state of taskStates) {
    for (const event of taskEvents) {
      const operation = operations[event];
      it(`${state} + ${event} -> ${nextTaskState(state, event) ?? 'no change'}`, async () => {
        const [run] = await engine.runs(tenant, nodes);
        assert.ok(run);
        await forceTask(run, 'parent', 'RUNNING');
        await forceTask(run, 'task', state);
        await forceRun(run, 'RUNNING');
        await operation(run);
        assert.equal((await engine.states(run))['task'], nextTaskState(state, event) ?? state);
      });
    }
  }
});

describe('SQL and TypeScript agree about runs', () => {
  const settle = (completion: Completion) => async (run: string) => {
    await forceTask(run, 'a', 'RUNNING');
    return () => complete(run, 'a', completion);
  };
  /** Prepares the task, then returns the call that causes the event. */
  const operations: Record<RunEvent, (run: string) => Promise<() => Promise<unknown>>> = {
    TASK_CLAIMED: async (run) => {
      await forceTask(run, 'a', 'READY');
      return () => engine.claim(worker);
    },
    ALL_TASKS_SUCCEEDED: settle(completions.SUCCEED),
    ALL_TASKS_SETTLED_WITH_FAILURE: settle(completions.FAIL_FINAL),
    ACTIVE_TASKS_SETTLED: settle(completions.SUCCEED),
    CANCEL: async (run) => {
      await forceTask(run, 'a', 'RUNNING');
      return () => engine.cancel(tenant, run);
    },
    PAUSE: (run) => Promise.resolve(() => engine.control(tenant, run, 'pause')),
    RESUME_STARTED: async (run) => {
      await admin('UPDATE relay.workflow_runs SET started_at = now() WHERE id = $1', [run]);
      return () => engine.control(tenant, run, 'resume');
    },
    RESUME_UNSTARTED: (run) => Promise.resolve(() => engine.control(tenant, run, 'resume')),
  };
  const settling: readonly RunEvent[] = [
    'ALL_TASKS_SUCCEEDED',
    'ALL_TASKS_SETTLED_WITH_FAILURE',
    'ACTIVE_TASKS_SETTLED',
  ];

  it('every event is tested', () => {
    assert.deepEqual(Object.keys(operations).sort(), [...runEvents].sort());
  });

  for (const state of runStates) {
    for (const event of runEvents) {
      const operation = operations[event];
      // The same completion is a different event in a run that is being cancelled.
      const cancelling = event === 'ACTIVE_TASKS_SETTLED';
      const settles = settling.includes(event);
      if (settles && cancelling !== (state === 'CANCELLING')) continue;
      it(`${state} + ${event} -> ${nextRunState(state, event) ?? 'no change'}`, async () => {
        const [run] = await engine.runs(tenant, [{ id: 'a' }]);
        assert.ok(run);
        const act = await operation(run);
        await forceRun(run, state);
        const expected = nextRunState(state, event);
        if (settles && expected === undefined) {
          await assert.rejects(act(), { code: 'RL005' }); // An impossible state is reported.
        } else {
          await act();
        }
        assert.equal(await engine.runStatus(run), expected ?? state);
      });
    }
  }
});
