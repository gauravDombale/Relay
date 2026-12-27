import type { QueryResult, QueryResultRow } from 'pg';
import type { Pool } from './pool.ts';

/** The part of a client that transaction code may use. Release and commit stay private. */
export interface TransactionClient {
  query<Row extends QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

/** The transaction was rolled back although the caller's code reported success. */
export class TransactionAbortedError extends Error {
  constructor() {
    super('The transaction was aborted by an earlier error and has been rolled back');
    this.name = 'TransactionAbortedError';
  }
}

/**
 * Runs `work` in one transaction. Resolves only after a confirmed commit.
 * Any error rolls everything back and is rethrown.
 */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: TransactionClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  // The pool listens only to idle clients. A dropped connection must not crash the process.
  const onError = (error: Error): void => {
    connectionError = error;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await work({
      query: (text, values) => client.query(text, values === undefined ? undefined : [...values]),
    });
    // COMMIT on an aborted transaction succeeds but reports ROLLBACK. Without this check,
    // work that swallowed a database error would look committed.
    const commit = await client.query('COMMIT');
    if (commit.command !== 'COMMIT') throw new TransactionAbortedError();
    return result;
  } catch (error) {
    if (!(error instanceof TransactionAbortedError)) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        connectionError ??=
          rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
      });
    }
    throw error;
  } finally {
    client.off('error', onError);
    // Passing an error discards the connection instead of reusing one in an unknown state.
    client.release(connectionError);
  }
}
