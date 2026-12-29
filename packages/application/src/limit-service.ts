import { notFound } from './errors.ts';
import { auditEntry, authorized, type Operation, type RequestContext } from './guard.ts';
import { isTaskType } from './handler-catalog.ts';
import type { TenantLimits, TenantStores } from './ports.ts';

const manage = (action: string, type: string): Operation => ({
  permission: 'limit:manage',
  action,
  resourceType: 'task_type_limit',
  resourceId: type,
});

/** What a tenant may use, and what it uses now. */
export class LimitService {
  readonly #stores: TenantStores;

  constructor(stores: TenantStores) {
    this.#stores = stores;
  }

  get(context: RequestContext): Promise<TenantLimits> {
    const read: Operation = {
      permission: 'run:read',
      action: 'limit.read',
      resourceType: 'tenant',
      resourceId: context.tenantId,
    };
    return authorized(this.#stores, context, read, (store) => store.findLimits());
  }

  /**
   * Limits how many tasks of one type run at the same time. Running tasks go on, so a lower limit
   * takes effect as they end.
   */
  putTaskTypeLimit(context: RequestContext, type: string, maxActive: number): Promise<void> {
    const operation = manage('limit.task_type.put', type);
    return authorized(this.#stores, context, operation, async (store) => {
      if (!isTaskType(type)) throw notFound('The task type');
      await store.putTaskTypeLimit(type, maxActive);
      await store.audit({ ...auditEntry(context, operation, 'ALLOWED'), details: { maxActive } });
    });
  }

  removeTaskTypeLimit(context: RequestContext, type: string): Promise<void> {
    const operation = manage('limit.task_type.remove', type);
    return authorized(this.#stores, context, operation, async (store) => {
      if (!(await store.removeTaskTypeLimit(type))) throw notFound('The limit');
      await store.audit(auditEntry(context, operation, 'ALLOWED'));
    });
  }
}
