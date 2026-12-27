import type { FastifyRequest } from 'fastify';
import type { Identity, RequestContext } from '@relay/application';
import { ProblemDetails } from '@relay/contracts';

/** Every documented route can answer with Problem Details. */
export const problemResponses = { '4xx': ProblemDetails, '5xx': ProblemDetails };

export function identityOf(request: FastifyRequest): Identity {
  // Reaching this means a route was registered without authentication. Refuse to continue.
  if (request.identity === null) throw new Error('The route is missing authentication');
  return request.identity;
}

export const contextOf = (
  request: FastifyRequest,
  { tenantId }: { readonly tenantId: string },
): RequestContext => ({ identity: identityOf(request), tenantId, requestId: request.id });
