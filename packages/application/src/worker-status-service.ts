import { authorized, type Operation, type RequestContext } from './guard.ts';
import type { TenantStores, WorkerStatus } from './ports.ts';

/** Three missed reports. Then a worker was probably killed, or cannot reach the database. */
const silentMs = 30_000;

/** Which workers there are, and what waits for them. For people only: nothing decides by it. */
export class WorkerStatusService {
  readonly #stores: TenantStores;

  constructor(stores: TenantStores) {
    this.#stores = stores;
  }

  get(context: RequestContext): Promise<WorkerStatus> {
    const read: Operation = {
      permission: 'run:read',
      action: 'worker.list',
      resourceType: 'worker',
    };
    return authorized(this.#stores, context, read, (store) => store.findWorkerStatus(silentMs));
  }
}
