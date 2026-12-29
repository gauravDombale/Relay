import createClient from 'openapi-fetch';
import { isObject } from '../lib/json.ts';
import type { paths } from './schema.d.ts';

/** Same origin, so the browser sends the session cookie by itself. */
export const api = createClient<paths>();

export interface Problem {
  readonly path: string;
  readonly message: string;
}

/** An answer that is not a success. */
export class ApiError extends Error {
  readonly status: number;
  /** The API's own code, or empty if the answer came from the proxy. */
  readonly code: string;
  /** What is wrong with a definition or an input, with the place of each problem. */
  readonly problems: readonly Problem[];

  constructor(status: number, body: unknown) {
    const { title, code, problems } = isObject(body) ? body : {};
    super(typeof title === 'string' ? title : 'Relay did not answer');
    this.name = 'ApiError';
    this.status = status;
    this.code = typeof code === 'string' ? code : '';
    this.problems = Array.isArray(problems) ? problems.filter(isProblem) : [];
  }
}

const isProblem = (value: unknown): value is Problem =>
  isObject(value) && typeof value['path'] === 'string' && typeof value['message'] === 'string';

/** Returns the data, or throws. The body of a failed answer may come from the proxy. */
export async function answer<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<{ data: T; serverTime: number }> {
  const { data, error, response } = await request;
  if (data === undefined || !response.ok) throw new ApiError(response.status, error);
  const time = Date.parse(response.headers.get('date') ?? '');
  return { data, serverTime: Number.isNaN(time) ? Date.now() : time };
}

/** For a change that is answered without a body, which would look like a lost answer otherwise. */
export async function withoutBody(
  request: Promise<{ error?: unknown; response: Response }>,
): Promise<{ data?: true; error?: unknown; response: Response }> {
  const { error, response } = await request;
  return { error, response, ...(response.ok && { data: true }) };
}

/**
 * True if a change may have been made although no success was reported: the answer was lost, or
 * the server failed after it began.
 */
export const isUnconfirmed = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status >= 500 || error.status === 408;

export const isSignedOut = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 401;

/** Asking again can help when the server was busy or could not be reached. */
export const isTemporary = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status >= 500 || [408, 429].includes(error.status);
