import { ApplicationError } from '@relay/application';

function databaseCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/** Lock timeout, deadlock, serialization failure and too many connections. All are temporary. */
const temporary = new Set(['55P03', '40P01', '40001', '53300', '57P01', '57P03']);

/** Turns expected database errors into application errors. Others pass through unchanged. */
export function translateError(error: unknown): unknown {
  const code = databaseCode(error);
  if (code === undefined || error instanceof ApplicationError) return error;
  if (temporary.has(code)) {
    return new ApplicationError('TEMPORARILY_UNAVAILABLE', 'The service is busy. Try again soon');
  }
  switch (code) {
    case 'RL001':
      return new ApplicationError('QUOTA_EXCEEDED', 'A limit for this account has been reached');
    case '23503':
      return new ApplicationError('NOT_FOUND', 'A referenced item was not found');
    case '23505':
      return new ApplicationError('CONFLICT', 'An item with the same name already exists');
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
