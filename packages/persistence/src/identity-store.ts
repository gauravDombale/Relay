import { isTokenScope, type IdentityStore, type TenantSummary } from '@relay/application';
import { translated } from './errors.ts';
import type { Pool } from './pool.ts';

export function createIdentityStore(pool: Pool): IdentityStore {
  return {
    login: async (login, sessionHash, sessionSeconds) => {
      await translated(
        pool.query('SELECT relay.login_user($1, $2, $3, $4, $5, $6)', [
          login.issuer,
          login.subject,
          login.email,
          login.displayName,
          sessionHash,
          sessionSeconds,
        ]),
      );
    },
    findSession: async (sessionHash) => {
      const result = await translated(
        pool.query<{ user_id: string; email: string | null; display_name: string | null }>(
          'SELECT user_id, email, display_name FROM relay.authenticate_session($1)',
          [sessionHash],
        ),
      );
      const row = result.rows[0];
      return row && { userId: row.user_id, email: row.email, displayName: row.display_name };
    },
    revokeSession: async (sessionHash) => {
      await translated(pool.query('SELECT relay.revoke_session($1)', [sessionHash]));
    },
    findToken: async (tokenHash) => {
      const result = await translated(
        pool.query<{ tenant_id: string; token_id: string; scopes: string[] }>(
          'SELECT tenant_id, token_id, scopes FROM relay.authenticate_token($1)',
          [tokenHash],
        ),
      );
      const row = result.rows[0];
      return (
        row && {
          id: row.token_id,
          tenantId: row.tenant_id,
          scopes: row.scopes.filter(isTokenScope),
        }
      );
    },
    tenantsOf: async (userId) => {
      const result = await translated(
        pool.query<TenantSummary>(
          'SELECT tenant_id AS id, name, role FROM relay.user_tenants($1)',
          [userId],
        ),
      );
      return result.rows;
    },
    createTenant: async (userId, name, requestId) => {
      const result = await translated(
        pool.query<{ id: string }>('SELECT relay.create_tenant($1, $2, $3) AS id', [
          userId,
          name,
          requestId,
        ]),
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('create_tenant returned nothing');
      return row.id;
    },
  };
}
