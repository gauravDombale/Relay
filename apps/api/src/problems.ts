import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import { ApplicationError, type ApplicationErrorCode } from '@relay/application';

export interface Problem {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly problems?: readonly {
    readonly code: string;
    readonly path: string;
    readonly message: string;
  }[];
}

/** Framework rejections that a client can cause, mapped to stable public codes. */
const clientProblems: Readonly<Record<number, Omit<Problem, 'status'>>> = {
  400: { code: 'INVALID_REQUEST', title: 'The request is invalid' },
  404: { code: 'NOT_FOUND', title: 'The resource was not found' },
  408: { code: 'REQUEST_TIMEOUT', title: 'The request took too long to arrive' },
  413: { code: 'PAYLOAD_TOO_LARGE', title: 'The request body is too large' },
  415: { code: 'UNSUPPORTED_MEDIA_TYPE', title: 'The content type is not supported' },
};

const applicationStatus: Readonly<Record<ApplicationErrorCode, number>> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  LAST_OWNER: 409,
  NAME_TAKEN: 409,
  IDEMPOTENCY_MISMATCH: 409,
  INVALID_TRANSITION: 409,
  ACKNOWLEDGEMENT_REQUIRED: 409,
  NOT_PUBLISHED: 409,
  STORAGE_LIMIT_REACHED: 409,
  REVISION_MISMATCH: 412,
  INVALID_DEFINITION: 422,
  INVALID_INPUT: 422,
  QUOTA_EXCEEDED: 429,
  TOO_MANY_STREAMS: 429,
  TEMPORARILY_UNAVAILABLE: 503,
};

export function sendProblem(reply: FastifyReply, problem: Problem): FastifyReply {
  return reply
    .code(problem.status)
    .header('content-type', 'application/problem+json')
    .serializer((body: unknown) => JSON.stringify(body))
    .send({ type: 'about:blank', ...problem, requestId: reply.request.id });
}

/** Every error from a parsed request leaves as RFC 9457 Problem Details, without internals. */
export function registerProblems(app: FastifyInstance): void {
  app.setNotFoundHandler((_request, reply) =>
    sendProblem(reply, { status: 404, code: 'NOT_FOUND', title: 'The resource was not found' }),
  );
  app.setErrorHandler((error: FastifyError | ApplicationError, request, reply) => {
    if (error instanceof ApplicationError) {
      const status = applicationStatus[error.code];
      if (status === 503) request.log.warn({ err: error.cause }, 'database unavailable');
      else request.log.info({ code: error.code }, 'request refused');
      if (status === 429 || status === 503) reply.header('retry-after', status === 429 ? '5' : '1');
      return sendProblem(reply, {
        status,
        code: error.code,
        title: error.message,
        ...(error.problems.length === 0 ? {} : { problems: error.problems }),
      });
    }
    const status = error.statusCode ?? 500;
    const known = clientProblems[status];
    if (known !== undefined) {
      request.log.info({ code: known.code, reason: error.code }, 'request rejected');
      // Messages can name an unexpected property, but never repeat a submitted value.
      const problems = error.validation?.slice(0, 20).map((issue) => ({
        code: 'INVALID_REQUEST',
        path: `${error.validationContext ?? 'request'}${issue.instancePath.slice(0, 200)}`,
        message: (issue.message ?? 'is invalid').slice(0, 200),
      }));
      return sendProblem(reply, { status, ...known, ...(problems && { problems }) });
    }
    request.log.error({ err: error }, 'request failed');
    return sendProblem(reply, {
      status: 500,
      code: 'INTERNAL_ERROR',
      title: 'An unexpected error occurred',
    });
  });
}
