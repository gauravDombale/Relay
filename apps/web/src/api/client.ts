import createClient from 'openapi-fetch';
import type { paths } from './schema.d.ts';

/** Same origin, so the browser sends the session cookie by itself. */
export const api = createClient<paths>();

/** An answer that is not a success. Status 0 means that there was no answer. */
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Returns the data, or throws. The body of a failed answer may come from the proxy. */
export async function answer<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<{ data: T; serverTime: number }> {
  const { data, error, response } = await request;
  if (data === undefined || !response.ok) {
    const title: unknown =
      typeof error === 'object' && error !== null ? Reflect.get(error, 'title') : undefined;
    throw new ApiError(response.status, typeof title === 'string' ? title : 'Relay did not answer');
  }
  const time = Date.parse(response.headers.get('date') ?? '');
  return { data, serverTime: Number.isNaN(time) ? Date.now() : time };
}

export const isSignedOut = (error: unknown): boolean =>
  error instanceof ApiError && error.status === 401;

/** Asking again can help when the server was busy or could not be reached. */
export const isTemporary = (error: unknown): boolean =>
  !(error instanceof ApiError) || error.status >= 500 || [408, 429].includes(error.status);
