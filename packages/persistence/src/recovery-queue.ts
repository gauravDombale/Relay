import type {
  ExpiredLease,
  Inconsistency,
  OverdueRun,
  QueueStatus,
  RecoveryQueue,
} from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';

const firstTenant = '00000000-0000-0000-0000-000000000000';

export function createRecoveryQueue(pool: Pool): RecoveryQueue {
  return {
    expiredLeases: async (limit) => {
      const result = await translated(
        pool.query<ExpiredLease>(
          `SELECT tenant_id AS "tenantId", run_id AS "runId", task_id AS "taskId",
             node_id AS "nodeId", attempt, fence, effect_class AS "effectClass", retry,
             timed_out AS "timedOut", trace_context AS trace, started_ms AS "startedAt"
           FROM relay.expired_leases($1)`,
          [limit],
        ),
      );
      return result.rows;
    },
    settleExpired: async (lease, recovery) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ settled: boolean }>(
            'SELECT relay.settle_expired($1, $2, $3, $4, $5, $6) AS settled',
            [
              lease.tenantId,
              lease.taskId,
              lease.fence,
              recovery.next,
              JSON.stringify(recovery.error),
              recovery.next === 'RETRY_WAIT' ? recovery.delayMs : null,
            ],
          ),
        ),
      );
      return result.rows[0]?.settled === true;
    },
    overdueRuns: async (limit) => {
      const result = await translated(
        pool.query<OverdueRun>(
          'SELECT tenant_id AS "tenantId", run_id AS "runId" FROM relay.overdue_runs($1)',
          [limit],
        ),
      );
      return result.rows;
    },
    expireRun: async ({ tenantId, runId }) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ status: string | null }>('SELECT relay.expire_run($1, $2) AS status', [
            tenantId,
            runId,
          ]),
        ),
      );
      return typeof result.rows[0]?.status === 'string';
    },
    tenantsWithDueRetries: async (limit) => {
      const result = await translated(
        pool.query<{ id: string }>('SELECT id FROM relay.tenants_with_due_retries($1) AS id', [
          limit,
        ]),
      );
      return result.rows.map(({ id }) => id);
    },
    promoteRetries: async (tenantId, limit) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ promoted: number }>('SELECT relay.promote_retries($1, $2) AS promoted', [
            tenantId,
            limit,
          ]),
        ),
      );
      return result.rows[0]?.promoted ?? 0;
    },
    tenants: async (limit, after = firstTenant) => {
      const result = await translated(
        pool.query<{ id: string }>('SELECT id FROM relay.tenants_after($1, $2) AS id', [
          after,
          limit,
        ]),
      );
      return result.rows.map(({ id }) => id);
    },
    findInconsistencies: async (tenantId) => {
      const result = await translated(
        pool.query<Inconsistency>(
          'SELECT problem, run_id AS "runId" FROM relay.find_inconsistencies($1)',
          [tenantId],
        ),
      );
      return result.rows;
    },
    status: async () => {
      const result = await translated(
        pool.query<QueueStatus>(
          `SELECT ready, active, oldest_ms AS "oldestMs", jsonb_build_object('runs', late_runs_ms,
             'leases', late_leases_ms, 'retries', late_retries_ms,
             'schedules', late_schedules_ms) AS "lateMs"
           FROM relay.queue_status()`,
        ),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('queue_status returned nothing');
      return row;
    },
    backups: async () => {
      const result = await translated(
        pool.query<{ backup: number; check: number; archive: number; damaged: boolean }>(
          `SELECT backup_ms AS backup, check_ms AS check, archive_ms AS archive, damaged
           FROM relay.backup_status()`,
        ),
      );
      const row = result.rows[0];
      if (row === undefined) return undefined;
      const { damaged, ...ageMs } = row;
      return { ageMs, damaged };
    },
  };
}
