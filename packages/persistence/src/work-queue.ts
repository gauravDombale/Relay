import type {
  ClaimedTask,
  CompletionResult,
  HeartbeatAnswer,
  TaskInput,
  WorkQueue,
} from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';

export function createWorkQueue(pool: Pool): WorkQueue {
  return {
    claim: async ({ workerId, handlers, slots, leaseMs }) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<ClaimedTask>(
            `SELECT tenant_id AS "tenantId", run_id AS "runId", task_id AS "taskId",
               node_id AS "nodeId", handler_type AS "handlerType",
               handler_version AS "handlerVersion", effect_class AS "effectClass", attempt, fence,
               lease_ms AS "leaseMs", deadline_ms AS "deadlineMs", trace_context AS trace,
               waited_ms AS "waitedMs"
             FROM relay.claim_tasks($1, $2, $3, $4, $5)`,
            [
              workerId,
              handlers.map(({ type }) => type),
              handlers.map(({ version }) => version),
              slots,
              leaseMs,
            ],
          ),
        ),
      );
      return result.rows;
    },
    loadInput: async (workerId, task) => {
      const result = await translated(
        pool.query<TaskInput>(
          `SELECT node -> 'config' AS config, node -> 'input' AS input, node -> 'retry' AS retry,
             run_input AS "runInput", outputs, too_large AS "tooLarge"
           FROM relay.load_task_input($1, $2, $3, $4)`,
          [task.tenantId, task.taskId, workerId, task.fence],
        ),
      );
      return result.rows[0];
    },
    heartbeat: async (workerId, task, leaseMs) => {
      const result = await translated(
        pool.query<HeartbeatAnswer>(
          `SELECT result, lease_ms AS "leaseMs" FROM relay.heartbeat_task($1, $2, $3, $4, $5)`,
          [task.tenantId, task.taskId, workerId, task.fence, leaseMs],
        ),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('heartbeat_task returned nothing');
      return row;
    },
    complete: async (workerId, task, completion) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ result: CompletionResult }>(
            'SELECT relay.complete_task($1, $2, $3, $4, $5, $6, $7, $8, $9) AS result',
            [
              task.tenantId,
              task.taskId,
              workerId,
              task.attempt,
              task.fence,
              completion.next,
              completion.next === 'SUCCEEDED' ? JSON.stringify(completion.output) : null,
              completion.next === 'SUCCEEDED' ? null : JSON.stringify(completion.error),
              completion.next === 'RETRY_WAIT' ? completion.delayMs : null,
            ],
          ),
        ),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('complete_task returned nothing');
      return row.result;
    },
    report: async ({ workerId, state, slots, handlers }) => {
      const types = handlers.map(({ type }) => type);
      const versions = handlers.map(({ version }) => version);
      await translated(
        pool.query('SELECT relay.report_worker($1, $2, $3, $4, $5)', [
          workerId,
          state,
          slots,
          types,
          versions,
        ]),
      );
    },
  };
}
