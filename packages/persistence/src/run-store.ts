import type { Run, RunStore, StartedRun, StartRunCommand } from '@relay/application';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';
import { isoTime } from './sql.ts';
import type { TransactionClient } from './transaction.ts';

export function createRunStore(client: TransactionClient, tenantId: string): RunStore {
  return {
    findRun: async (id) => {
      const result = await client.query<Run>(
        `SELECT r.id, r.workflow_id AS "workflowId", v.version_no AS version, r.status, r.input,
           r.total, r.succeeded, r.failed, r.unfinished, r.cancel_reason AS "cancelReason",
           ${isoTime('r.created_at')} AS "createdAt", ${isoTime('r.deadline_at')} AS "deadlineAt",
           ${isoTime('r.started_at')} AS "startedAt", ${isoTime('r.finished_at')} AS "finishedAt"
         FROM relay.workflow_runs r
         JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
         WHERE r.tenant_id = $1 AND r.id = $2`,
        [tenantId, id],
      );
      return result.rows[0];
    },
    findIdempotentRun: async (actorId, key) => {
      const result = await client.query<StartedRun & { requestHash: Buffer }>(
        `SELECT k.request_hash AS "requestHash", r.id, r.workflow_id AS "workflowId",
           v.version_no AS version, r.status, ${isoTime('r.created_at')} AS "createdAt",
           true AS replayed
         FROM relay.idempotency_keys k
         JOIN relay.workflow_runs r ON r.tenant_id = k.tenant_id AND r.id = k.run_id
         JOIN relay.workflow_versions v ON v.tenant_id = r.tenant_id AND v.id = r.version_id
         WHERE k.tenant_id = $1 AND k.actor_id = $2 AND k.operation = 'run.start' AND k.key = $3
           AND k.expires_at > clock_timestamp()`,
        [tenantId, actorId, key],
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      const { requestHash, ...run } = row;
      return { requestHash, run };
    },
  };
}

/** One statement, so the locks inside are never held across a round trip. */
export async function startRun(pool: Pool, command: StartRunCommand): Promise<StartedRun> {
  const result = await retryConflicts(() =>
    pool.query<StartedRun>(
      `SELECT run_id AS id, workflow_id AS "workflowId", version_no AS version, status,
         ${isoTime('created_at')} AS "createdAt", replayed
       FROM relay.start_run($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        command.tenantId,
        command.actor.kind,
        command.actor.id,
        command.allowedRoles,
        command.requestId,
        command.idempotencyKey,
        command.requestHash,
        command.versionId,
        JSON.stringify(command.input),
      ],
    ),
  );
  const run = result.rows[0];
  if (run === undefined) throw new Error('start_run returned nothing');
  return run;
}
