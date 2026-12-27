import { setTimeout as delay } from 'node:timers/promises';
import { databaseCode } from './errors.ts';

const attempts = 3;

/**
 * Repeats a transaction that PostgreSQL rolled back because of a deadlock or a serialization
 * conflict. Nothing was committed in those cases, so repeating it is always safe.
 */
export async function retryConflicts<T>(
  transaction: () => Promise<T>,
  random: () => number = Math.random,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await transaction();
    } catch (error) {
      const code = databaseCode(error);
      if (attempt === attempts || (code !== '40P01' && code !== '40001')) throw error;
      await delay(random() * 25 * 2 ** attempt);
    }
  }
}
