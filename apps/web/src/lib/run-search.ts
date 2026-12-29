import type { paths } from '../api/schema.d.ts';
import { isUuid } from './ids.ts';

type Query = NonNullable<paths['/api/v1/tenants/{tenantId}/runs']['get']['parameters']['query']>;
export type RunStatus = NonNullable<Query['status']>;

/** What a person looks for, as it is written in the address of the page. */
export interface RunSearch {
  readonly status?: RunStatus;
  readonly workflow?: string;
  /** Days on the calendar of the reader. Both are included. */
  readonly from?: string;
  readonly to?: string;
}

/** OPEN is every run that has not ended. */
export const runStatuses: readonly RunStatus[] = [
  'OPEN',
  'QUEUED',
  'RUNNING',
  'PAUSED',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
];

/** Far enough for every run, and near enough for every time zone and the API. */
export const firstDay = '2000-01-01';
export const lastDay = '2099-12-31';

function isDay(value: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || value < firstDay || value > lastDay) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/** Reads an address or a form. What it does not understand is left out, and the form shows that. */
export function readSearch(values: Readonly<Record<string, unknown>>): RunSearch {
  const text = (name: string) => {
    const value = values[name];
    return typeof value === 'string' ? value : '';
  };
  const status = runStatuses.find((known) => known === text('status'));
  const [workflow, from, to] = [text('workflow'), text('from'), text('to')];
  return {
    ...(status !== undefined && { status }),
    ...(isUuid(workflow) && { workflow }),
    ...(isDay(from) && { from }),
    ...(isDay(to) && { to }),
  };
}

/** The part of the address after the path, or nothing. */
export function writeSearch(search: RunSearch, cursor?: string): string {
  const { status, workflow, from, to } = search;
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries({ status, workflow, from, to, cursor })) {
    if (value !== undefined) query.set(name, value);
  }
  return query.size === 0 ? '' : `?${query}`;
}

/** The moment at which a day begins where the reader is. Such a day may have 23 or 25 hours. */
function startOf(day: string, daysLater = 0): string {
  const [year = 0, month = 1, date = 1] = day.split('-').map(Number);
  return new Date(year, month - 1, date + daysLater).toISOString();
}

export function toQuery({ status, workflow, from, to }: RunSearch): Query {
  return {
    ...(status !== undefined && { status }),
    ...(workflow !== undefined && { workflowId: workflow }),
    ...(from !== undefined && { createdFrom: startOf(from) }),
    ...(to !== undefined && { createdBefore: startOf(to, 1) }),
  };
}
