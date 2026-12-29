import { ApplicationError } from './errors.ts';
import type { RunFilter } from './ports.ts';

/** The last row a client has seen. Rows are ordered newest first, then by ID. */
export interface Position {
  readonly at: string;
  readonly id: string;
}

export interface PageRequest {
  readonly limit: number;
  readonly after?: Position | undefined;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

const defaultLimit = 50;
const cursorPattern =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d{6}Z)_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

/** Refuses what PostgreSQL would reject, such as 31 February or the year 0. */
function isMoment(seconds: string): boolean {
  const time = Date.parse(`${seconds}Z`);
  return time >= 0 && new Date(time).toISOString().startsWith(seconds);
}

/** Checks the times of a search. The contract has checked the rest. */
export function readRunFilter(query: RunFilter): RunFilter {
  const { status, workflowId, createdFrom, createdBefore } = query;
  const problems = Object.entries({ createdFrom, createdBefore })
    .filter(([, time]) => time !== undefined && !isMoment(time.slice(0, 19)))
    .map(([path]) => ({
      code: 'INVALID_VALUE' as const,
      path,
      message: 'is not a date that exists',
    }));
  if (problems.length > 0) {
    throw new ApplicationError('INVALID_INPUT', 'The search is not valid', problems);
  }
  return { status, workflowId, createdFrom, createdBefore };
}

/** Reads a cursor that came from a client, so nothing about it is trusted. */
export function readPage(query: {
  readonly limit?: string | undefined;
  readonly cursor?: string | undefined;
}): PageRequest {
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  if (query.cursor === undefined) return { limit };
  const text = Buffer.from(query.cursor, 'base64url').toString();
  const [, seconds, fraction, id] = cursorPattern.exec(text) ?? [];
  if (!seconds || !fraction || !id || !isMoment(seconds)) {
    throw new ApplicationError('INVALID_INPUT', 'The cursor is not valid');
  }
  return { limit, after: { at: `${seconds}${fraction}`, id } };
}

/** Stores return one row more than asked, which shows whether another page exists. */
export function toPage<T>(
  rows: readonly T[],
  { limit }: PageRequest,
  position: (row: T) => Position,
): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  if (rows.length <= limit || last === undefined) return { items, nextCursor: null };
  const { at, id } = position(last);
  return { items, nextCursor: Buffer.from(`${at}_${id}`).toString('base64url') };
}
