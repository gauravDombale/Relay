import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { Metrics } from '@relay/telemetry';
import { sendSignInProblem } from './auth/routes.ts';
import { sendProblem } from './problems.ts';

export interface Ingress {
  readonly requestsPerMinute: number;
  readonly signInsPerMinute: number;
  /** Addresses or ranges of the proxies whose `x-forwarded-for` is believed. */
  readonly trustedProxies: readonly string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Refused because its address sent too much. */
    limited: boolean;
  }
}

const timeWindow = 60_000;

/**
 * Limits what one address may send, before anything expensive happens. The counts belong to this
 * process, so each replica allows the full number. They protect the service; the exact limits of
 * a tenant are in PostgreSQL (ADR 0011). Each limit remembers 5,000 addresses at a time, and
 * forgets the one that was quiet for longest first.
 */
export async function registerRequestLimits(
  app: FastifyInstance,
  ingress: Ingress,
  metrics?: Metrics,
): Promise<void> {
  await app.register(rateLimit, { global: false });
  const limits = {
    requests: app.createRateLimit({ max: ingress.requestsPerMinute, timeWindow }),
    'sign-in': app.createRateLimit({ max: ingress.signInsPerMinute, timeWindow }),
  };
  const reports = app.createRateLimit({ max: 1, timeWindow });
  const countLimited = metrics?.counter(
    'relay_api_limited_total',
    'Requests refused because their address sent too many',
    ['limit'],
    [{ limit: 'requests' }, { limit: 'sign-in' }],
  );
  let warnedAboutProxy = ingress.trustedProxies.length > 0;

  app.decorateRequest('limited', false);
  app.addHook('onRequest', async (request, reply) => {
    if (!warnedAboutProxy && request.headers['x-forwarded-for'] !== undefined) {
      warnedAboutProxy = true;
      request.log.warn(
        'a proxy that TRUSTED_PROXIES does not list forwards requests: its users share one limit',
      );
    }
    const route = request.routeOptions.url ?? '';
    const limit = route.startsWith('/auth/') && route !== '/auth/logout' ? 'sign-in' : 'requests';
    const result = await limits[limit](request);
    if (result.isAllowed || !result.isExceeded) return undefined;

    request.limited = true;
    countLimited?.({ limit });
    const report = await reports(request);
    if (!report.isAllowed && !report.isExceeded) {
      request.log.warn({ address: request.ip, limit }, 'an address sent too many requests');
    }
    reply.header('retry-after', String(result.ttlInSeconds));
    const problem = {
      status: 429,
      code: 'TOO_MANY_REQUESTS',
      title: 'Your address sent too many requests. Wait before you try again',
    };
    return limit === 'sign-in'
      ? sendSignInProblem(request, reply, problem)
      : sendProblem(reply, problem);
  });
}
