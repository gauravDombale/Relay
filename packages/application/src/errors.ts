import type { Problem } from '@relay/domain';

export type ApplicationErrorCode =
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'LAST_OWNER'
  | 'NAME_TAKEN'
  | 'QUOTA_EXCEEDED'
  | 'STORAGE_LIMIT_REACHED'
  | 'REVISION_MISMATCH'
  | 'INVALID_DEFINITION'
  | 'INVALID_INPUT'
  | 'NOT_PUBLISHED'
  | 'IDEMPOTENCY_MISMATCH'
  | 'INVALID_TRANSITION'
  | 'ACKNOWLEDGEMENT_REQUIRED'
  | 'TOO_MANY_STREAMS'
  | 'TEMPORARILY_UNAVAILABLE';

/** An expected failure with a stable public code. Messages are safe to show to clients. */
export class ApplicationError extends Error {
  readonly code: ApplicationErrorCode;
  readonly problems: readonly Problem[];

  constructor(
    code: ApplicationErrorCode,
    message: string,
    problems: readonly Problem[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ApplicationError';
    this.code = code;
    this.problems = problems;
  }
}

export const notFound = (what: string): ApplicationError =>
  new ApplicationError('NOT_FOUND', `${what} was not found`);
