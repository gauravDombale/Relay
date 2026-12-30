import type {
  ControlledRun,
  ControlRunCommand,
  FailedTask,
  Run,
  RunEvent,
  RunStore,
  RunSummary,
  StartedRun,
  StartRunCommand,
  RerunCommand,
  Task,
  TaskAttempt,
  TaskSummary,
} from '@relay/application';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';
import { isoTime } from './sql.ts';
import type { TransactionClient } from './transaction.ts';

const runColumns = `r.id, r.workflow_id AS "workflowId", w.name AS "workflowName",
  v.version_no AS version, r.status,
  r.total, r.succeeded, r.failed, r.unfinished, r.cancel_reason AS "cancelReason",
  ${isoTime('r.created_at')} AS "createdAt", ${isoTime('r.deadline_at')} AS "deadlineAt",
  ${isoTime('r.started_at')} AS "startedAt", ${isoTime('r.finished_at')} AS "finishedAt",
  r.rerun_of AS "rerunOf", r.rerun_mode AS "rerunMode"`;
const runTables = `relay.workflow_runs r
  JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
  JOIN relay.workflows w ON w.tenant_id = r.tenant_id AND w.id = r.workflow_id`;
/** Only the parts of a stored error that are meant for users. */
const errorOf = (column: string): string =>
  `CASE WHEN ${column} IS NOT NULL THEN jsonb_build_object(
     'code', ${column} -> 'code', 'message', ${column} -> 'message') END AS error`;
const taskColumns = `k.id, k.run_id AS "runId", k.node_id AS "nodeId", k.state,
  k.handler_type AS "handlerType", k.handler_version AS "handlerVersion",
  k.effect_class AS "effectClass", k.attempt_count AS attempts, k.max_attempts AS "maxAttempts",
  CASE WHEN k.state = 'RETRY_WAIT' THEN ${isoTime('k.available_at')} END AS "retryAt",
  ${errorOf('k.error')}, ${isoTime('k.finished_at')} AS "finishedAt", k.imported,
  k.state = 'READY' AND NOT k.claimable AS held`;

export function createRunStore(client: TransactionClient, tenantId: string): RunStore {
  const exists = async (table: 'workflow_runs' | 'task_runs', id: string): Promise<boolean> => {
    const result = await client.query(
      `SELECT 1 FROM relay.${table} WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    return result.rows.length === 1;
  };

  return {
    findRun: async (id) => {
      const result = await client.query<Run>(
        `SELECT ${runColumns}, r.input FROM ${runTables} WHERE r.tenant_id = $1 AND r.id = $2`,
        [tenantId, id],
      );
      return result.rows[0];
    },
    listRuns: async ({ limit, after }, filter) => {
      const result = await client.query<RunSummary>(
        `SELECT ${runColumns} FROM ${runTables}
         WHERE r.tenant_id = $1
           AND ($2::timestamptz IS NULL OR (r.created_at, r.id) < ($2::timestamptz, $3::uuid))
           -- Planned for these very values, so what is not asked for costs nothing.
           AND ($5::text IS NULL OR
             CASE WHEN $5 = 'OPEN' THEN r.finished_at IS NULL ELSE r.status = $5 END)
           AND ($6::uuid IS NULL OR r.workflow_id = $6)
           AND ($7::timestamptz IS NULL OR r.created_at >= $7)
           AND ($8::timestamptz IS NULL OR r.created_at < $8)
         ORDER BY r.created_at DESC, r.id DESC LIMIT $4`,
        [
          tenantId,
          after?.at ?? null,
          after?.id ?? null,
          limit + 1,
          filter.status ?? null,
          filter.workflowId ?? null,
          filter.createdFrom ?? null,
          filter.createdBefore ?? null,
        ],
      );
      return result.rows;
    },
    hasRun: (id) => exists('workflow_runs', id),
    listTasks: async (runId) => {
      const result = await client.query<TaskSummary>(
        `SELECT ${taskColumns} FROM relay.task_runs k
         WHERE k.tenant_id = $1 AND k.run_id = $2 ORDER BY k.node_index LIMIT 100`,
        [tenantId, runId],
      );
      return result.rows;
    },
    listFailedTasks: async ({ limit, after }) => {
      const result = await client.query<FailedTask>(
        `SELECT k.id, k.run_id AS "runId", r.workflow_id AS "workflowId",
           w.name AS "workflowName", v.version_no AS version, k.node_id AS "nodeId",
           k.handler_type AS "handlerType", k.effect_class AS "effectClass",
           k.attempt_count AS attempts, k.max_attempts AS "maxAttempts", ${errorOf('k.error')},
           ${isoTime('k.finished_at')} AS "failedAt"
         FROM relay.task_runs k
         JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
         JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
         JOIN relay.workflows w ON w.tenant_id = r.tenant_id AND w.id = r.workflow_id
         WHERE k.tenant_id = $1 AND k.state = 'FAILED'
           AND ($2::timestamptz IS NULL OR (k.finished_at, k.id) < ($2::timestamptz, $3::uuid))
         ORDER BY k.finished_at DESC, k.id DESC LIMIT $4`,
        [tenantId, after?.at ?? null, after?.id ?? null, limit + 1],
      );
      return result.rows;
    },
    hasTask: (id) => exists('task_runs', id),
    findTask: async (id) => {
      const result = await client.query<Task>(
        `SELECT ${taskColumns}, k.output FROM relay.task_runs k
         WHERE k.tenant_id = $1 AND k.id = $2`,
        [tenantId, id],
      );
      return result.rows[0];
    },
    listAttempts: async (taskId) => {
      const result = await client.query<TaskAttempt>(
        `SELECT a.attempt_no AS attempt, a.worker_id AS "workerId",
           ${isoTime('a.started_at')} AS "startedAt", ${isoTime('a.finished_at')} AS "finishedAt",
           a.outcome, ${errorOf('a.error')}
         FROM relay.task_attempts a
         WHERE a.tenant_id = $1 AND a.task_id = $2 ORDER BY a.attempt_no LIMIT 100`,
        [tenantId, taskId],
      );
      return result.rows;
    },
    findProgress: async (id) => {
      const result = await client.query<{ lastSeq: string; finished: boolean }>(
        `SELECT (next_event_seq - 1)::text AS "lastSeq",
           status IN ('SUCCEEDED', 'FAILED', 'CANCELLED') AS finished
         FROM relay.workflow_runs WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      return result.rows[0];
    },
    listEvents: async (runId, after, limit) => {
      const result = await client.query<RunEvent>(
        `SELECT e.seq::text AS seq, e.type, e.payload_version AS "payloadVersion", e.payload,
           ${isoTime('e.at')} AS at
         FROM relay.run_events e
         WHERE e.tenant_id = $1 AND e.run_id = $2 AND e.seq > $3::bigint
         ORDER BY e.seq LIMIT $4`,
        [tenantId, runId, after, limit],
      );
      return result.rows;
    },
    listUncertainTasks: async (runId) => {
      const result = await client.query<{ nodeId: string }>(
        `SELECT node_id AS "nodeId" FROM relay.uncertain_tasks($1, $2) ORDER BY node_index`,
        [tenantId, runId],
      );
      return result.rows.map(({ nodeId }) => nodeId);
    },
    findIdempotentRun: async (operation, actorId, key) => {
      const result = await client.query<StartedRun & { requestHash: Buffer }>(
        `SELECT k.request_hash AS "requestHash", r.id, r.workflow_id AS "workflowId",
           v.version_no AS version, r.status, ${isoTime('r.created_at')} AS "createdAt",
           true AS replayed
         FROM relay.idempotency_keys k
         JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
         JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
         WHERE k.tenant_id = $1 AND k.actor_id = $2 AND k.operation = $4 AND k.key = $3
           AND k.expires_at > clock_timestamp()`,
        [tenantId, actorId, key, operation],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      const { requestHash, ...run } = row;
      return { requestHash, run };
    },
  };
}

/** One statement, so the locks inside are never held across a round trip. */
async function create(
  pool: Pool,
  call: string,
  command: Omit<StartRunCommand, 'versionId' | 'input'>,
  values: readonly unknown[],
): Promise<StartedRun> {
  const result = await retryConflicts(() =>
    pool.query<StartedRun>(
      `SELECT run_id AS id, workflow_id AS "workflowId", version_no AS version, status,
         ${isoTime('created_at')} AS "createdAt", replayed
       FROM ${call}`,
      [
        command.tenantId,
        command.actor.kind,
        command.actor.id,
        command.allowedRoles,
        command.requestId,
        command.idempotencyKey,
        command.requestHash,
        ...values,
      ],
    ),
  );
  const run = result.rows[0];
  if (run === undefined) throw new Error('the database returned no run');
  return run;
}

export const startRun = (pool: Pool, command: StartRunCommand): Promise<StartedRun> =>
  create(pool, 'relay.start_run($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)', command, [
    command.versionId,
    JSON.stringify(command.input),
    command.trace ?? null,
  ]);

export const rerun = (pool: Pool, command: RerunCommand): Promise<StartedRun> =>
  create(pool, 'relay.rerun_run($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)', command, [
    command.sourceRunId,
    command.mode,
    command.acknowledged,
    command.trace ?? null,
  ]);

/** One statement, for the same reason. */
export async function controlRun(pool: Pool, command: ControlRunCommand): Promise<ControlledRun> {
  const result = await retryConflicts(() =>
    pool.query<{ status: string }>(
      'SELECT relay.control_run($1, $2, $3, $4, $5, $6, $7, $8) AS status',
      [
        command.tenantId,
        command.actor.kind,
        command.actor.id,
        command.allowedRoles,
        command.requestId,
        command.runId,
        command.control,
        command.reason ?? null,
      ],
    ),
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('control_run returned nothing');
  return { id: command.runId, status: row.status };
}
