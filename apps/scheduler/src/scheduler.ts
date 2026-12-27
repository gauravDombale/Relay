import { setTimeout as delay } from 'node:timers/promises';
import {
  ApplicationError,
  type ExpiredLease,
  type Recovery,
  type RecoveryQueue,
} from '@relay/application';
import { decideRetry } from '@relay/domain';
import { Metrics, type Labels, type Logger } from '@relay/telemetry';

export interface SchedulerOptions {
  readonly queue: RecoveryQueue;
  readonly logger: Logger;
  /** Pause between looking for expired leases and due retries. */
  readonly sweepMs: number;
  /** Pause between checking all counters. */
  readonly reconcileMs: number;
  readonly random?: () => number;
  readonly metrics?: Metrics;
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
  readonly #passSeconds: (seconds: number, labels: Labels) => void;
  readonly #countRecovered: (labels: Labels) => void;
  readonly #countReleased: (labels: Labels, by: number) => void;
  readonly #countInconsistency: (labels: Labels) => void;
  #lastSweepAt = 0;
  #loops: Promise<unknown> | undefined;

  constructor(options: SchedulerOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
    const metrics = options.metrics ?? new Metrics();
    this.#passSeconds = metrics.duration('relay_scheduler_pass_seconds', 'Time for one pass', [
      'pass',
      'result',
    ]);
    this.#countRecovered = metrics.counter(
      'relay_scheduler_recovered_attempts_total',
      'Attempts ended because their lease expired',
      ['code'],
    );
    this.#countReleased = metrics.counter(
      'relay_scheduler_released_retries_total',
      'Retries made ready',
    );
    this.#countInconsistency = metrics.counter(
      'relay_scheduler_inconsistencies_total',
      'Problems found by reconciliation. Anything above 0 is a bug',
      ['problem'],
    );
    metrics.gauge(
      'relay_scheduler_last_sweep_timestamp_seconds',
      'When the last complete sweep ended. An old value means that recovery has stopped',
      () => this.#lastSweepAt,
    );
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
      const startedAt = performance.now();
      let result = 'failed';
      try {
        await pass();
        result = 'succeeded';
        if (name === 'sweep') this.#lastSweepAt = Date.now() / 1_000;
      } catch (error) {
        this.#options.logger.warn({ err: error, pass: name }, 'pass failed; it will be repeated');
      }
      this.#passSeconds((performance.now() - startedAt) / 1_000, { pass: name, result });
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
          this.#countRecovered({ code: recovery.error.code });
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
        if (promoted === 0) continue;
        this.#countReleased({}, promoted);
        logger.info({ tenantId, promoted }, 'retries are ready');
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
            this.#countInconsistency({ problem: found.problem });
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
