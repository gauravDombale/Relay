import { randomBytes } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { contentSecurityPolicy, readSettings } from './lib/settings.ts';

/**
 * Puts the API and the console on one origin, and gives every page its own nonce.
 * It makes no access decision: only the API does (ADR 0006).
 */
export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (/^\/(?:api|auth)\//.test(pathname)) {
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
