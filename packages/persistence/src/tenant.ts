import type { Pool } from './pool.ts';
import { withTransaction, type TransactionClient } from './transaction.ts';

/**
 * Runs `work` in a transaction that can see only one tenant. The setting is local to the
 * transaction, so it cannot leak to the next user of the pooled connection.
 */
export function withTenant<T>(
  pool: Pool,
  tenantId: string,
  work: (client: TransactionClient) => Promise<T>,
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    return work(client);
  });
}
