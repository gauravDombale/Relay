import { ApplicationError, notFound } from './errors.ts';
import { rolePermissions, type Identity, type Permission } from './identity.ts';
import type { AuditEntry, TenantStore, TenantStores } from './ports.ts';

export interface RequestContext {
  readonly identity: Identity;
  readonly tenantId: string;
  readonly requestId: string;
  /** The W3C `traceparent` of the request. A run that it starts continues this trace. */
  readonly trace?: string | undefined;
}

export interface Operation {
  readonly permission: Permission;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId?: string;
}

async function permissionsOf(
  { identity, tenantId }: RequestContext,
  store: TenantStore,
): Promise<readonly Permission[] | undefined> {
  if (identity.kind === 'token') {
    return identity.tenantId === tenantId ? identity.scopes : undefined;
  }
  const role = await store.roleOf(identity.id);
  return role === undefined ? undefined : rolePermissions[role];
}

export function auditEntry(
  context: RequestContext,
  operation: Operation,
  outcome: AuditEntry['outcome'],
): AuditEntry {
  return {
    actor: context.identity,
    requestId: context.requestId,
    action: operation.action,
    resourceType: operation.resourceType,
    resourceId: operation.resourceId ?? null,
    outcome,
  };
}

/**
 * Checks the caller's permission and does the work in one transaction.
 * Outsiders get "not found", so they cannot learn which tenants exist.
 */
export async function authorized<T>(
  stores: TenantStores,
  context: RequestContext,
  operation: Operation,
  work: (store: TenantStore) => Promise<T>,
): Promise<T> {
  const denied = new ApplicationError('FORBIDDEN', 'You do not have permission to do this');
  try {
    return await stores.inTenant(context.tenantId, async (store) => {
      const permissions = await permissionsOf(context, store);
      if (permissions === undefined) throw notFound('The tenant');
      if (!permissions.includes(operation.permission)) throw denied;
      return work(store);
    });
  } catch (error) {
    if (error === denied) {
      // A separate transaction, because the refused one was rolled back.
      await stores.inTenant(context.tenantId, (store) =>
        store.audit(auditEntry(context, operation, 'DENIED')),
      );
    }
    throw error;
  }
}
