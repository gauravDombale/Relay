import type { LimitStore, TenantLimits } from '@relay/application';
import type { TransactionClient } from './transaction.ts';

export function createLimitStore(client: TransactionClient, tenantId: string): LimitStore {
  return {
    findLimits: async () => {
      const result = await client.query<TenantLimits>(
        `SELECT
           jsonb_build_object('limit', l.max_active_tasks, 'used', t.active_tasks) AS "activeTasks",
           jsonb_build_object('limit', l.max_open_runs, 'used', t.open_runs) AS "openRuns",
           jsonb_build_object('limit', l.max_ready_tasks, 'used', t.ready_tasks) AS "readyTasks",
           jsonb_build_object('limit', l.max_stored_bytes, 'used', t.run_bytes + coalesce((
             SELECT s.definition_bytes FROM relay.tenant_storage s
             WHERE s.tenant_id = l.tenant_id), 0)) AS "storedBytes",
           (SELECT coalesce(jsonb_agg(jsonb_build_object('type', c.handler_type,
              'limit', c.max_active, 'used', (
                SELECT count(*) FROM relay.task_runs k WHERE k.tenant_id = c.tenant_id
                  AND k.handler_type = c.handler_type AND k.state = 'RUNNING'))
              ORDER BY c.handler_type), '[]')
            FROM relay.task_type_limits c WHERE c.tenant_id = l.tenant_id) AS "taskTypes"
         FROM relay.tenant_limits l JOIN relay.tenant_runtime t ON t.tenant_id = l.tenant_id
         WHERE l.tenant_id = $1`,
        [tenantId],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('the tenant has no limits');
      return row;
    },
    putTaskTypeLimit: async (type, maxActive) => {
      await client.query(
        `INSERT INTO relay.task_type_limits (tenant_id, handler_type, max_active)
         VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, handler_type) DO UPDATE SET max_active = EXCLUDED.max_active`,
        [tenantId, type, maxActive],
      );
    },
    removeTaskTypeLimit: async (type) => {
      const result = await client.query(
        'DELETE FROM relay.task_type_limits WHERE tenant_id = $1 AND handler_type = $2',
        [tenantId, type],
      );
      return result.rowCount === 1;
    },
  };
}
