import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';

interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
}

/** Framework rejections that a client can cause, mapped to stable public codes. */
const clientProblems: Readonly<Record<number, Omit<Problem, 'status'>>> = {
  400: { code: 'INVALID_REQUEST', title: 'The request is invalid' },
  404: { code: 'NOT_FOUND', title: 'The resource was not found' },
  408: { code: 'REQUEST_TIMEOUT', title: 'The request took too long to arrive' },
  413: { code: 'PAYLOAD_TOO_LARGE', title: 'The request body is too large' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', title: 'The content type is not supported' },
};

export function sendProblem(reply: FastifyReply, problem: Problem): FastifyReply {
  return reply
    .code(problem.status)
    .header('content-type', 'application/problem+json')
    .serializer((body: unknown) => JSON.stringify(body))
    .send({ type: 'about:blank', ...problem, requestId: reply.request.id });
}

/** Every error from a parsed request leaves as RFC 9457 Problem Details, without internal messages. */
export function registerProblems(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) =>
    sendProblem(reply, { status: 404, code: 'NOT_FOUND', title: 'The resource was not found' }),
  );
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    const known = clientProblems[status];
    if (known !== undefined) {
      request.log.info({ code: known.code, reason: error.code }, 'request rejected');
      return sendProblem(reply, { status, ...known });
    }
    request.log.error({ err: error }, 'request failed');
    return sendProblem(reply, {
      status: 500,
      code: 'INTERNAL_ERROR',
      title: 'An unexpected error occurred',
    });
  });
}
