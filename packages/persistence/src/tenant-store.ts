import {
  isRole,
  type ApiToken,
  type Member,
  type TenantStore,
  type TenantStores,
} from '@relay/application';
import { translated } from './errors.ts';
import { createLimitStore } from './limit-store.ts';
import type { Pool } from './pool.ts';
import { controlRun, createRunStore, rerun, startRun } from './run-store.ts';
import { createScheduleStore } from './schedule-store.ts';
import { isoTime } from './sql.ts';
import { withTenant } from './tenant.ts';
import type { TransactionClient } from './transaction.ts';
import { createWorkerStatusStore } from './worker-status-store.ts';
import { createWorkflowStore } from './workflow-store.ts';

const tokenColumns = `id, name, scopes, ${isoTime('created_at')} AS "createdAt",
  ${isoTime('expires_at')} AS "expiresAt", ${isoTime('revoked_at')} AS "revokedAt"`;

// Row-level security already limits every statement. The explicit tenant is a second barrier.
function createTenantStore(client: TransactionClient, tenantId: string): TenantStore {
  return {
    ...createWorkflowStore(client, tenantId),
    ...createRunStore(client, tenantId),
    ...createLimitStore(client, tenantId),
    ...createScheduleStore(client, tenantId),
    ...createWorkerStatusStore(client, tenantId),
    roleOf: async (userId) => {
      const result = await client.query<{ role: string }>(
        'SELECT role FROM relay.memberships WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, userId],
      );
      const role = result.rows[0]?.role;
      return role !== undefined && isRole(role) ? role : undefined;
    },
    audit: async (entry) => {
      await client.query(
        `INSERT INTO relay.audit_events (tenant_id, actor_kind, actor_id, action, resource_type,
           resource_id, outcome, request_id, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          tenantId,
          entry.actor.kind,
          entry.actor.id,
          entry.action,
          entry.resourceType,
          entry.resourceId,
          entry.outcome,
          entry.requestId,
          JSON.stringify(entry.details ?? {}),
        ],
      );
    },
    listMembers: async () => {
      const result = await client.query<Member>(
        `SELECT user_id AS "userId", email, display_name AS "displayName", role,
           ${isoTime('created_at')} AS "createdAt" FROM relay.member_profiles()`,
      );
      return result.rows;
    },
    lockOwners: async () => {
      const result = await client.query<{ user_id: string }>(
        `SELECT user_id FROM relay.memberships WHERE tenant_id = $1 AND role = 'owner'
         ORDER BY user_id FOR UPDATE`,
        [tenantId],
      );
      return result.rows.map((row) => row.user_id);
    },
    putMember: async (userId, role) => {
      await client.query(
        `INSERT INTO relay.memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = excluded.role`,
        [tenantId, userId, role],
      );
    },
    removeMember: async (userId) => {
      const result = await client.query(
        'DELETE FROM relay.memberships WHERE tenant_id = $1 AND user_id = $2',
        [tenantId, userId],
      );
      return result.rowCount === 1;
    },
    listTokens: async () => {
      const result = await client.query<ApiToken>(
        `SELECT ${tokenColumns} FROM relay.api_tokens WHERE tenant_id = $1
         ORDER BY created_at DESC, id LIMIT 500`,
        [tenantId],
      );
      return result.rows;
    },
    createToken: async (token) => {
      const result = await client.query<ApiToken>(
        `INSERT INTO relay.api_tokens (tenant_id, name, token_hash, scopes, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, clock_timestamp() + make_interval(days => $6))
         RETURNING ${tokenColumns}`,
        [tenantId, token.name, token.hash, token.scopes, token.createdBy, token.lifetimeDays],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('the token was not returned');
      return row;
    },
    revokeToken: async (id) => {
      const result = await client.query(
        `UPDATE relay.api_tokens SET revoked_at = clock_timestamp()
         WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
        [tenantId, id],
      );
      return result.rowCount === 1;
    },
  };
}

export function createTenantStores(pool: Pool): TenantStores {
  return {
    startRun: (command) => translated(startRun(pool, command)),
    rerun: (command) => translated(rerun(pool, command)),
    controlRun: (command) => translated(controlRun(pool, command)),
    inTenant: (tenantId, work) =>
      translated(withTenant(pool, tenantId, (client) => work(createTenantStore(client, tenantId)))),
  };
}
