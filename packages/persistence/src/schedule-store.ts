import {
  ApplicationError,
  type ScheduleFiring,
  type ScheduleStore,
  type Schedule,
  type ScheduleSummary,
} from '@relay/application';
import { databaseCode } from './errors.ts';
import { isoTime } from './sql.ts';
import type { TransactionClient } from './transaction.ts';

const summaryColumns = `s.id, s.name, v.workflow_id AS "workflowId", w.name AS "workflowName",
  v.version_no AS version, s.cron, s.time_zone AS "timeZone", s.misfire_policy AS misfire,
  s.overlap_policy AS overlap, s.next_fire_at IS NOT NULL AS enabled,
  ${isoTime('s.next_fire_at')} AS "nextFireAt", (
    SELECT count(*)::integer FROM relay.schedule_firings f WHERE f.tenant_id = s.tenant_id
      AND f.schedule_id = s.id AND f.status = 'PENDING') AS waiting,
  s.last_run_id AS "lastRunId", s.revision, ${isoTime('s.created_at')} AS "createdAt",
  ${isoTime('s.updated_at')} AS "updatedAt"`;
const source = `relay.workflow_schedules s
  JOIN relay.workflow_versions v ON v.tenant_id = s.tenant_id AND v.id = s.version_id
  JOIN relay.workflows w ON w.tenant_id = v.tenant_id AND w.id = v.workflow_id`;

const timestamp = (time: number | null): string | null =>
  time === null ? null : new Date(time).toISOString();

async function uniqueName<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (databaseCode(error) !== '23505') throw error;
    throw new ApplicationError('NAME_TAKEN', 'Another schedule already has this name');
  }
}

export function createScheduleStore(client: TransactionClient, tenantId: string): ScheduleStore {
  const find = async (id: string, lock: string): Promise<Schedule | undefined> => {
    const result = await client.query<Schedule>(
      `SELECT ${summaryColumns}, s.input FROM ${source}
       WHERE s.tenant_id = $1 AND s.id = $2 ${lock}`,
      [tenantId, id],
    );
    return result.rows[0];
  };

  return {
    listSchedules: async ({ limit, after }) => {
      const result = await client.query<ScheduleSummary>(
        `SELECT ${summaryColumns} FROM ${source}
         WHERE s.tenant_id = $1
           AND ($2::timestamptz IS NULL OR (s.created_at, s.id) < ($2::timestamptz, $3::uuid))
         ORDER BY s.created_at DESC, s.id DESC LIMIT $4`,
        [tenantId, after?.at ?? null, after?.id ?? null, limit + 1],
      );
      return result.rows;
    },
    findSchedule: (id) => find(id, ''),
    lockSchedule: (id) => find(id, 'FOR UPDATE OF s'),
    currentTime: async () => {
      const result = await client.query<{ now: number }>(
        `SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::double precision AS now`,
      );
      const now = result.rows[0]?.now;
      if (now === undefined) throw new Error('the database did not tell the time');
      return now;
    },
    hasRoomForSchedule: async () => {
      // Held until the end, so that two requests cannot both take the last place.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('relay.schedules:' || $1::text, 0))`,
        [tenantId],
      );
      const result = await client.query<{ room: boolean }>(
        `SELECT l.max_schedules > (
           SELECT count(*) FROM relay.workflow_schedules s WHERE s.tenant_id = l.tenant_id) AS room
         FROM relay.tenant_limits l WHERE l.tenant_id = $1`,
        [tenantId],
      );
      return result.rows[0]?.room === true;
    },
    createSchedule: async (values, nextFireAt) => {
      const result = await uniqueName(
        client.query<{ id: string }>(
          `INSERT INTO relay.workflow_schedules (tenant_id, name, version_id, cron, time_zone, input,
             misfire_policy, overlap_policy, next_fire_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [
            tenantId,
            values.name,
            values.versionId,
            values.cron,
            values.timeZone,
            JSON.stringify(values.input),
            values.misfire,
            values.overlap,
            timestamp(nextFireAt),
          ],
        ),
      );
      const id = result.rows[0]?.id;
      if (id === undefined) throw new Error('the schedule was not returned');
      return id;
    },
    replaceSchedule: async (id, values) => {
      await uniqueName(
        client.query(
          `UPDATE relay.workflow_schedules SET name = $3, version_id = $4, cron = $5,
             time_zone = $6, input = $7, misfire_policy = $8, overlap_policy = $9,
             revision = revision + 1, updated_at = clock_timestamp()
           WHERE tenant_id = $1 AND id = $2`,
          [
            tenantId,
            id,
            values.name,
            values.versionId,
            values.cron,
            values.timeZone,
            JSON.stringify(values.input),
            values.misfire,
            values.overlap,
          ],
        ),
      );
    },
    setNextFiring: async (id, nextFireAt) => {
      await client.query(
        `UPDATE relay.workflow_schedules SET next_fire_at = $3
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, timestamp(nextFireAt)],
      );
    },
    enableSchedule: async (id, nextFireAt) => {
      await client.query(
        `UPDATE relay.workflow_schedules
         SET next_fire_at = $3, revision = revision + 1, updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, timestamp(nextFireAt)],
      );
    },
    disableSchedule: async (id) => {
      await client.query(
        `UPDATE relay.workflow_schedules SET next_fire_at = NULL, backlog_retry_at = NULL,
           revision = revision + 1, updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id],
      );
      await client.query(
        `UPDATE relay.schedule_firings SET status = 'SKIPPED', reason = 'DISABLED'
         WHERE tenant_id = $1 AND schedule_id = $2 AND status = 'PENDING'`,
        [tenantId, id],
      );
    },
    deleteSchedule: async (id) => {
      const result = await client.query(
        'DELETE FROM relay.workflow_schedules WHERE tenant_id = $1 AND id = $2',
        [tenantId, id],
      );
      return result.rowCount === 1;
    },
    listFirings: async (id, { limit, after }) => {
      const result = await client.query<ScheduleFiring>(
        `SELECT ${isoTime('f.scheduled_at')} AS "scheduledAt", f.status, f.reason,
           f.run_id AS "runId", ${isoTime('f.missed_since')} AS "missedSince",
           ${isoTime('f.created_at')} AS "createdAt"
         FROM relay.schedule_firings f WHERE f.tenant_id = $1 AND f.schedule_id = $2
           AND ($3::timestamptz IS NULL OR f.scheduled_at < $3::timestamptz)
         ORDER BY f.scheduled_at DESC LIMIT $4`,
        [tenantId, id, after?.at ?? null, limit + 1],
      );
      return result.rows;
    },
  };
}
