import type { DemoProvider } from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';

/**
 * Use a pool of its own, so that waiting for the provider never delays a heartbeat. A failed
 * call is not repeated here: whether that is safe depends on the operation.
 */
export function createDemoProvider(pool: Pool): DemoProvider {
  return {
    notify: async (key, request) => {
      const result = await translated(
        pool.query<{ receipt: string; duplicate: boolean }>(
          'SELECT receipt, duplicate FROM demo_provider.notify($1, $2)',
          [key, JSON.stringify(request)],
        ),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('notify returned nothing');
      return row;
    },
    charge: async (reference, request) => {
      const result = await translated(
        pool.query<{ receipt: string }>('SELECT demo_provider.charge($1, $2) AS receipt', [
          reference,
          JSON.stringify(request),
        ]),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('charge returned nothing');
      return row;
    },
  };
}
