import type { FastifyInstance } from 'fastify';
import type { Span, Tracing } from '@relay/telemetry';

declare module 'fastify' {
  interface FastifyRequest {
    /** Missing for health checks, event streams and addresses that do not exist. */
    span: Span | undefined;
  }
}

/**
 * Each request begins a trace of its own. A `traceparent` from outside is ignored: anybody could
 * send one, and so join the traces of others or have everything recorded.
 */
export function registerRequestTraces(app: FastifyInstance, tracing: Tracing): void {
  app.decorateRequest('span', undefined);
  app.addHook('onRequest', async (request, reply) => {
    const { url: route, config } = request.routeOptions;
    // A stream lasts for as long as someone watches, which says nothing about the work.
    if (route === undefined || route.startsWith('/health/') || config.stream === true) return;
    // The route's pattern, because an address can hold anything.
    const span = tracing.start(`${request.method} ${route}`, {
      kind: 'server',
      attributes: {
        'http.request.method': request.method,
        'http.route': route,
        'relay.request_id': request.id,
      },
    });
    request.span = span;
    request.log = request.log.child({ traceId: span.traceId });
    reply.log = request.log;
  });
  app.addHook('onResponse', async (request, reply) => {
    // Refused floods are counted elsewhere. Here they would push out what matters.
    if (request.limited) return;
    request.span?.set({ 'http.response.status_code': reply.statusCode });
    request.span?.end({ failed: reply.statusCode >= 500 });
  });
}
