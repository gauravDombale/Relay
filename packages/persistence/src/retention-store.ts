import type { OldRun, PurgedRows, PurgedRuns, Retention } from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';

export function createRetention(pool: Pool): Retention {
  return {
    oldRuns: async ({ runDays }, limit) => {
      const result = await translated(
        pool.query<OldRun>(
          'SELECT tenant_id AS "tenantId", run_id AS "runId", tasks FROM relay.old_runs($1, $2)',
          [runDays, limit],
        ),
      );
      return result.rows;
    },
    purgeRuns: async (tenantId, runIds, { runDays }) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<PurgedRuns>(
            `SELECT runs, tasks, bytes::float8 AS bytes FROM relay.purge_runs($1, $2, $3)`,
            [tenantId, runIds, runDays],
          ),
        ),
      );
      return result.rows[0] ?? { runs: 0, tasks: 0, bytes: 0 };
    },
    purgeExpired: async ({ runDays, auditDays }, limit) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<PurgedRows>(
            `SELECT idempotency_keys AS "idempotencyKeys", sessions, firings,
               audit_events AS "auditEvents"
             FROM relay.purge_expired($1, $2, $3)`,
            [runDays, auditDays, limit],
          ),
        ),
      );
      return result.rows[0] ?? { idempotencyKeys: 0, sessions: 0, firings: 0, auditEvents: 0 };
    },
  };
}
