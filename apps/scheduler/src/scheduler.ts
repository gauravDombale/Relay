import { setTimeout as delay } from 'node:timers/promises';
import {
  ApplicationError,
  type ExpiredLease,
  type Recovery,
  type FiringResult,
  type RecoveryQueue,
  type ScheduleQueue,
} from '@relay/application';
import { decideRetry, findTimeZone, parseCron, planFiring } from '@relay/domain';
import { Metrics, type Labels, type Logger } from '@relay/telemetry';

export interface SchedulerOptions {
  readonly queue: RecoveryQueue;
  readonly schedules: ScheduleQueue;
  readonly logger: Logger;
  /** Pause between looking for overdue runs, expired leases, due retries and due schedules. */
  readonly sweepMs: number;
  /** Pause between checking all counters. */
  readonly reconcileMs: number;
  readonly random?: () => number;
  readonly metrics?: Metrics;
}

const batch = 100;
/** Many schedules are due at a full hour. One pass handles this many batches, then pauses. */
const batchesPerPass = 10;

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
  readonly #countTimeout: (labels: Labels) => void;
  readonly #countReleased: (labels: Labels, by: number) => void;
  readonly #countInconsistency: (labels: Labels) => void;
  readonly #countFiring: (labels: Labels) => void;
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
    this.#countTimeout = metrics.counter(
      'relay_scheduler_run_timeouts_total',
      'Runs cancelled because they passed their deadline',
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
    this.#countFiring = metrics.counter(
      'relay_scheduler_firings_total',
      'What happened at the times of schedules. BACKLOG_FULL means that runs were lost to a limit',
      ['result'],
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
      this.#repeat('schedules', sweepMs, () => this.fireSchedules()),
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

  /**
   * One look for overdue runs, for expired leases and for due retries. Overdue runs come first, so
   * that none of their tasks is tried again. A failure in one part does not stop the others.
   */
  async sweep(): Promise<void> {
    const failures: unknown[] = [];
    const parts = [
      () => this.#expireRuns(),
      () => this.#recoverLeases(),
      () => this.#promoteRetries(),
    ];
    for (const part of parts) {
      try {
        await part();
      } catch (error) {
        failures.push(error);
      }
    }
    // The cause, because that is what the log shows of an error.
    if (failures.length > 0) throw new Error('The sweep is not complete', { cause: failures });
  }

  async #expireRuns(): Promise<void> {
    const { queue, logger } = this.#options;
    const busyTenants = new Set<string>();
    for (const run of await queue.overdueRuns(batch)) {
      if (this.#stopping.signal.aborted) return;
      if (busyTenants.has(run.tenantId)) continue;
      try {
        if (!(await queue.expireRun(run))) continue;
        this.#countTimeout({});
        logger.warn({ ...run }, 'run cancelled because it passed its deadline');
      } catch (error) {
        if (isTemporary(error)) busyTenants.add(run.tenantId);
        logger.error({ err: error, ...run }, 'cannot cancel an overdue run');
      }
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

  /** Starts runs that waited for a limit, then those whose time has come. */
  async fireSchedules(): Promise<void> {
    const { schedules } = this.#options;
    try {
      await this.#eachSchedule(
        () => schedules.schedulesWithBacklog(batch),
        ({ tenantId, id }) => schedules.retryFiring(tenantId, id),
      );
    } finally {
      await this.#eachSchedule(
        () => schedules.dueSchedules(batch),
        async (due) => {
          const cron = parseCron(due.cron);
          const plan =
            cron.ok && findTimeZone(due.timeZone) !== undefined
              ? planFiring({ ...due, cron: cron.value }, due.dueAt, due.now)
              : undefined;
          // Both were checked when they were stored, so this needs a person to look at it.
          if (plan === undefined) throw new Error('The schedule cannot be read any more');
          return schedules.fire(due, plan);
        },
      );
    }
  }

  async #eachSchedule<T extends { readonly tenantId: string; readonly id: string }>(
    find: () => Promise<readonly T[]>,
    handle: (schedule: T) => Promise<FiringResult | undefined>,
  ): Promise<void> {
    const { logger } = this.#options;
    const busyTenants = new Set<string>();
    for (let round = 0; round < batchesPerPass; round += 1) {
      const found = await find();
      let handled = 0;
      for (const schedule of found) {
        if (this.#stopping.signal.aborted) return;
        const { tenantId, id } = schedule;
        if (busyTenants.has(tenantId)) continue;
        try {
          const result = await handle(schedule);
          if (result === undefined) continue;
          handled += 1;
          this.#countFiring({ result });
          const level = result === 'BACKLOG_FULL' ? 'error' : 'info';
          logger[level]({ tenantId, scheduleId: id, result }, 'schedule fired');
        } catch (error) {
          if (isTemporary(error)) busyTenants.add(tenantId);
          logger.error({ err: error, tenantId, scheduleId: id }, 'cannot fire a schedule');
        }
      }
      // Without progress, the next look would find the same schedules again.
      if (found.length < batch || handled === 0) return;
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
