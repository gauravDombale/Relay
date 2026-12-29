import type { WorkerInstance, WorkerStatusStore, WorkingType } from '@relay/application';
import { isoTime } from './sql.ts';
import type { TransactionClient } from './transaction.ts';

const isSilent = `last_seen_at < clock_timestamp() - $2 * interval '1 millisecond'`;

export function createWorkerStatusStore(
  client: TransactionClient,
  tenantId: string,
): WorkerStatusStore {
  return {
    findWorkerStatus: async (silentMs) => {
      // Workers serve every tenant. Only the tasks of this one are counted.
      const workers = await client.query<WorkerInstance>(
        `SELECT w.id, s.state, w.slots, coalesce(k.running, 0) AS running,
           ${isoTime('w.started_at')} AS "startedAt", ${isoTime('w.last_seen_at')} AS "lastSeenAt",
           (SELECT coalesce(jsonb_agg(jsonb_build_object('type', h.type, 'version', h.version)
              ORDER BY h.type, h.version), '[]')
            FROM unnest(w.handler_types, w.handler_versions) h (type, version)) AS "taskTypes"
         FROM relay.worker_instances w
         CROSS JOIN LATERAL (SELECT CASE
           WHEN w.state <> 'STOPPED' AND w.${isSilent} THEN 'SILENT' ELSE w.state END AS state) s
         LEFT JOIN (
           SELECT t.lease_owner, count(*)::integer AS running FROM relay.task_runs t
           WHERE t.tenant_id = $1 AND t.state = 'RUNNING' GROUP BY t.lease_owner
         ) k ON k.lease_owner = w.id
         WHERE w.last_seen_at > clock_timestamp() - interval '1 hour'
         ORDER BY array_position('{RUNNING,STOPPING,SILENT,STOPPED}', s.state),
           w.started_at DESC, w.id
         LIMIT 100`,
        [tenantId, silentMs],
      );
      const types = await client.query<WorkingType>(
        `WITH work AS (
           SELECT t.handler_type, t.handler_version, t.available_at AS since
           FROM relay.task_runs t WHERE t.tenant_id = $1 AND t.state = 'READY' AND t.claimable
           UNION ALL
           SELECT t.handler_type, t.handler_version, NULL
           FROM relay.task_runs t WHERE t.tenant_id = $1 AND t.state = 'RUNNING'
         ), types AS (
           SELECT handler_type, handler_version, count(since)::integer AS waiting,
             (count(*) - count(since))::integer AS running, min(since) AS since
           FROM work GROUP BY handler_type, handler_version
         )
         SELECT t.handler_type AS type, t.handler_version AS version, t.waiting, t.running,
           ${isoTime('t.since')} AS "waitingSince",
           (SELECT count(*)::integer FROM relay.worker_instances w
            WHERE w.state = 'RUNNING' AND NOT w.${isSilent} AND EXISTS (
              SELECT 1 FROM unnest(w.handler_types, w.handler_versions) h (type, version)
              WHERE h.type = t.handler_type AND h.version = t.handler_version)) AS workers
         FROM types t ORDER BY t.handler_type, t.handler_version LIMIT 200`,
        [tenantId, silentMs],
      );
      return { workers: workers.rows, taskTypes: types.rows };
    },
  };
}
