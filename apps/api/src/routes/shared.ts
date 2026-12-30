import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Identity, RequestContext } from '@relay/application';
import { ProblemDetails } from '@relay/contracts';
import { sendProblem } from '../problems.ts';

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
): RequestContext => ({
  identity: identityOf(request),
  tenantId,
  requestId: request.id,
  trace: request.span?.context,
});

export const etag = (revision: number): string => `"${revision}"`;

/** Reads the revision from If-Match, or answers with the reason it cannot be used. */
export function expectedRevision(
  header: string | undefined,
  reply: FastifyReply,
): number | undefined {
  if (header === undefined) {
    sendProblem(reply, {
      status: 428,
      code: 'PRECONDITION_REQUIRED',
      title: 'Send the ETag that you last read in the If-Match header',
    });
    return undefined;
  }
  const revision = /^"([1-9][0-9]{0,8})"$/.exec(header)?.[1];
  if (revision !== undefined) return Number(revision);
  sendProblem(reply, {
    status: 400,
    code: 'INVALID_REQUEST',
    title: 'If-Match must be one ETag returned by this API',
  });
  return undefined;
}

/** Every field of these bodies is optional, so the whole body is too. */
export const allowNoBody = (request: FastifyRequest, _reply: unknown, done: () => void): void => {
  const body: unknown = request.body;
  if (body === undefined || body === null) request.body = {};
  done();
};
