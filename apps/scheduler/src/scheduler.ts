import { setTimeout as delay } from 'node:timers/promises';
import {
  ApplicationError,
  type ExpiredLease,
  type Recovery,
  type RecoveryQueue,
} from '@relay/application';
import { decideRetry } from '@relay/domain';
import type { Logger } from '@relay/telemetry';

export interface SchedulerOptions {
  readonly queue: RecoveryQueue;
  readonly logger: Logger;
  /** Pause between looking for expired leases and due retries. */
  readonly sweepMs: number;
  /** Pause between checking all counters. */
  readonly reconcileMs: number;
  readonly random?: () => number;
}

const batch = 100;

const isTemporary = (error: unknown): boolean =>
  error instanceof ApplicationError && error.code === 'TEMPORARILY_UNAVAILABLE';

function recoveryFor(lease: ExpiredLease, random: () => number): Recovery {
  const code = lease.timedOut ? 'TIMEOUT' : 'LEASE_EXPIRED';
  const message = lease.timedOut
    ? 'The attempt exceeded its time limit'
    : 'The worker stopped responding';
  const decision = decideRetry(lease.retry, lease.effectClass, lease.attempt, { code }, random);
  return decision.kind === 'retry'
    ? { next: 'RETRY_WAIT', error: { code, message }, delayMs: decision.delayMs }
    : { next: 'FAILED', error: { code: decision.code, message } };
}

/**
 * Recovers work that nobody else will finish. It keeps nothing in memory between passes, so a
 * lost scheduler costs only time, and several can run together.
 */
export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #random: () => number;
  readonly #stopping = new AbortController();
  #loops: Promise<unknown> | undefined;

  constructor(options: SchedulerOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
  }

  start(): void {
    const { sweepMs, reconcileMs } = this.#options;
    this.#loops ??= Promise.all([
      this.#repeat('sweep', sweepMs, () => this.sweep()),
      this.#repeat('reconciliation', reconcileMs, () => this.reconcile()),
    ]);
  }

  /** Finishes the current transactions, then stops. */
  async stop(): Promise<void> {
    this.#stopping.abort();
    await this.#loops;
  }

  async #repeat(name: string, pauseMs: number, pass: () => Promise<void>): Promise<void> {
    const { signal } = this.#stopping;
    while (!signal.aborted) {
      try {
        await pass();
      } catch (error) {
        this.#options.logger.warn({ err: error, pass: name }, 'pass failed; it will be repeated');
      }
      await delay(pauseMs, undefined, { signal }).catch(() => undefined);
    }
  }

  /** One look for expired leases, then for due retries. A failure in one does not stop the other. */
  async sweep(): Promise<void> {
    try {
      await this.#recoverLeases();
    } finally {
      await this.#promoteRetries();
    }
  }

  async #recoverLeases(): Promise<void> {
    const { queue, logger } = this.#options;
    const busyTenants = new Set<string>();
    for (const lease of await queue.expiredLeases(batch)) {
      if (this.#stopping.signal.aborted) return;
      // Waiting for the same lock once per task would delay every other tenant.
      if (busyTenants.has(lease.tenantId)) continue;
      const { tenantId, runId, taskId, nodeId, attempt } = lease;
      const log = logger.child({ tenantId, runId, taskId, nodeId, attempt });
      try {
        const recovery = recoveryFor(lease, this.#random);
        if (await queue.settleExpired(lease, recovery)) {
          log.warn({ next: recovery.next, code: recovery.error.code }, 'attempt recovered');
        }
      } catch (error) {
        if (isTemporary(error)) busyTenants.add(tenantId);
        log.error({ err: error }, 'cannot recover an attempt');
      }
    }
  }

  async #promoteRetries(): Promise<void> {
    const { queue, logger } = this.#options;
    for (const tenantId of await queue.tenantsWithDueRetries(batch)) {
      if (this.#stopping.signal.aborted) return;
      try {
        const promoted = await queue.promoteRetries(tenantId, batch);
        if (promoted > 0) logger.info({ tenantId, promoted }, 'retries are ready');
      } catch (error) {
        logger.error({ err: error, tenantId }, 'cannot release retries');
      }
    }
  }

  /** Compares counters with rows for every tenant. Reports problems, and repairs nothing. */
  async reconcile(): Promise<void> {
    const { queue, logger } = this.#options;
    let after: string | undefined;
    do {
      const tenants: readonly string[] = await queue.tenants(batch, after);
      for (const tenantId of tenants) {
        if (this.#stopping.signal.aborted) return;
        try {
          for (const found of await queue.findInconsistencies(tenantId)) {
            logger.error({ tenantId, ...found }, 'inconsistent state found');
          }
        } catch (error) {
          logger.error({ err: error, tenantId }, 'cannot check a tenant');
        }
      }
      after = tenants.at(-1);
    } while (after !== undefined);
  }
}
