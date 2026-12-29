import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';

/** What the schedule pages read. Each function throws unless the API answered with data. */

export type Schedule =
  paths['/api/v1/tenants/{tenantId}/schedules/{scheduleId}']['get']['responses']['200']['content']['application/json'];

export interface SchedulePath {
  readonly tenantId: string;
  readonly scheduleId: string;
}

export const listSchedules = async (
  tenantId: string,
  cursor: string | undefined,
  signal: AbortSignal,
) => {
  const query = { limit: '25', ...(cursor !== undefined && { cursor }) };
  const params = { path: { tenantId }, query };
  return (await answer(api.GET('/api/v1/tenants/{tenantId}/schedules', { params, signal }))).data;
};

export const getSchedule = async (path: SchedulePath, signal: AbortSignal): Promise<Schedule> =>
  (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/schedules/{scheduleId}', { params: { path }, signal }),
    )
  ).data;

export const listFirings = async (
  path: SchedulePath,
  cursor: string | undefined,
  signal: AbortSignal,
) => {
  const query = { limit: '10', ...(cursor !== undefined && { cursor }) };
  const params = { path, query };
  return (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/schedules/{scheduleId}/firings', { params, signal }),
    )
  ).data;
};
