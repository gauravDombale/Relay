import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { contentSecurityPolicy, readSettings } from './lib/settings.ts';

/** The API's limit. It counts for itself when a request does not announce its size. */
const largestRequest = 1_200_000;

/** The same answer as the API's. */
const tooLarge = () =>
  NextResponse.json(
    {
      type: 'about:blank',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      title: 'The request body is too large',
    },
    {
      status: 413,
      headers: { 'content-type': 'application/problem+json', 'cache-control': 'no-store' },
    },
  );

/**
 * Puts the API and the console on one origin, and gives every page its own nonce.
 * It makes no access decision: only the API does (ADR 0006).
 */
export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (/^\/(?:api|auth)\//.test(pathname)) {
    // Next would forward the announced length with a body that it has cut off.
    if (Number(request.headers.get('content-length') ?? 0) > largestRequest) return tooLarge();
    return NextResponse.rewrite(
      new URL(`${pathname}${search}`, readSettings(process.env).apiOrigin),
    );
  }
  const nonce = randomBytes(16).toString('base64');
  const policy = contentSecurityPolicy(nonce, process.env.NODE_ENV === 'development');
  // Next reads the nonce from the request's policy and adds it to its own scripts.
  const headers = new Headers(request.headers);
  headers.set('content-security-policy', policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('content-security-policy', policy);
  return response;
}

export const config = { matcher: '/((?!_next/static/).*)' };
