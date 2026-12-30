import type { DueSchedule, FiringResult, ScheduleQueue } from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';
import { retryConflicts } from './retry.ts';

const timestamp = (time: number): string => new Date(time).toISOString();

export function createScheduleQueue(pool: Pool): ScheduleQueue {
  return {
    dueSchedules: async (limit) => {
      const result = await translated(
        pool.query<DueSchedule>(
          `SELECT tenant_id AS "tenantId", id, revision, cron, time_zone AS "timeZone",
             misfire_policy AS misfire, due_ms AS "dueAt", now_ms AS now
           FROM relay.due_schedules($1)`,
          [limit],
        ),
      );
      return result.rows;
    },
    fire: async ({ tenantId, id, revision, dueAt }, { fireAt, nextAt }, trace) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ result: FiringResult | null }>(
            'SELECT relay.fire_schedule($1, $2, $3, $4, $5, $6, $7) AS result',
            [
              tenantId,
              id,
              revision,
              timestamp(dueAt),
              fireAt === undefined ? null : timestamp(fireAt),
              timestamp(nextAt),
              trace ?? null,
            ],
          ),
        ),
      );
      return result.rows[0]?.result ?? undefined;
    },
    schedulesWithBacklog: async (limit) => {
      const result = await translated(
        pool.query<{ tenantId: string; id: string }>(
          'SELECT tenant_id AS "tenantId", id FROM relay.schedules_with_backlog($1)',
          [limit],
        ),
      );
      return result.rows;
    },
    retryFiring: async (tenantId, id, trace) => {
      const result = await translated(
        retryConflicts(() =>
          pool.query<{ result: FiringResult | null }>(
            'SELECT relay.retry_firing($1, $2, $3) AS result',
            [tenantId, id, trace ?? null],
          ),
        ),
      );
      return result.rows[0]?.result ?? undefined;
    },
  };
}
