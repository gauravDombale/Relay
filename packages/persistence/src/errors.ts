import { ApplicationError } from '@relay/application';

export function databaseCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Nothing is wrong with the request: the database is busy, restarting or unreachable. */
const temporary = new Set([
  '55P03', // lock timeout
  '57014', // statement timeout
  '40P01', // deadlock
  '40001', // serialization failure
  '53300', // too many connections
  '25P03', // idle too long inside a transaction
  '57P01', // shutting down
  '57P02', // crash of another connection
  '57P03', // starting up
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
]);

/**
 * The driver reports these without a code. After some of them the transaction may still have
 * been committed, so a client must repeat a start with the same idempotency key.
 */
const connectionProblem = new RegExp(
  `^(${[
    'timeout exceeded when trying to connect',
    'timeout expired',
    'Query read timeout',
    'Connection terminated',
    'Client has encountered a connection error',
    'Client was closed',
  ].join('|')})`,
);

/** Turns expected database errors into application errors. Others pass through unchanged. */
export function translateError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ApplicationError) return error;
  const code = databaseCode(error);
  if ((code !== undefined && temporary.has(code)) || connectionProblem.test(error.message)) {
    return new ApplicationError(
      'TEMPORARILY_UNAVAILABLE',
      'The service is busy. Try again soon',
      [],
      { cause: error },
    );
  }
  switch (code) {
    case 'RL001':
      return new ApplicationError('QUOTA_EXCEEDED', 'A limit for this account has been reached');
    case 'RL002':
      return new ApplicationError(
        'IDEMPOTENCY_MISMATCH',
        'This Idempotency-Key was already used for a different request',
      );
    case 'RL003':
      return new ApplicationError('FORBIDDEN', 'You do not have permission to do this');
    case 'RL006':
      return new ApplicationError('NOT_FOUND', 'The run was not found');
    case 'RL007':
      return new ApplicationError('INVALID_TRANSITION', 'The run is ending or has already ended');
    case 'RL008':
      return new ApplicationError(
        'ACKNOWLEDGEMENT_REQUIRED',
        'An effect of the earlier run may have happened. Check it first',
      );
    case 'RL009':
      return new ApplicationError(
        'STORAGE_LIMIT_REACHED',
        'This account stores as much as it may. Waiting does not help',
      );
    case 'RL010':
      return new ApplicationError(
        'TEMPORARILY_UNAVAILABLE',
        'Too much work is waiting. Try again soon',
      );
    case '23503':
      return new ApplicationError('NOT_FOUND', 'A referenced item was not found');
    default:
      return error;
  }
}

export async function translated<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw translateError(error);
  }
}
