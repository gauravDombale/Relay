import { setTimeout as delay } from 'node:timers/promises';
import {
  ApplicationError,
  firingResults,
  inconsistencies,
  type BackupStatus,
  type ExpiredLease,
  type Recovery,
  type FiringResult,
  type OldRun,
  type QueueStatus,
  type RecoveryQueue,
  type Retention,
  type RetentionLimits,
  type ScheduleQueue,
} from '@relay/application';
import { decideRetry, findTimeZone, parseCron, planFiring } from '@relay/domain';
import { Metrics, Tracing, type Labels, type Logger } from '@relay/telemetry';

export interface SchedulerOptions {
  readonly queue: RecoveryQueue;
  readonly schedules: ScheduleQueue;
  readonly store: Retention;
  readonly logger: Logger;
  /** Pause between looking for overdue runs, expired leases, due retries and due schedules. */
  readonly sweepMs: number;
  /** Pause between checking all counters. */
  readonly reconcileMs: number;
  /** Pause between looking for data that is too old. */
  readonly retentionMs: number;
  /** Pause between measuring the queue. */
  readonly measureMs?: number;
  readonly retention: RetentionLimits;
  readonly random?: () => number;
  readonly metrics?: Metrics;
  readonly tracing?: Tracing;
}

const batch = 100;
/** Many schedules are due at a full hour. One pass handles this many batches, then pauses. */
const batchesPerPass = 10;
/**
 * Removing runs holds their tenant's lock for some tens of milliseconds, so each transaction stops
 * at this many tasks, and then lets others work. A single run can have more, up to 100.
 */
const tasksPerPurge = 50;
const purgePauseMs = 10;
const purgeBatch = 1_000;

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

/** Groups runs until a group has this many tasks. A run is never split. */
export function inBatches(runs: readonly OldRun[], maxTasks: number): string[][] {
  const batches: string[][] = [];
  let tasks = Infinity;
  for (const run of runs) {
    if (tasks + run.tasks > maxTasks) {
      batches.push([]);
      tasks = 0;
    }
    batches.at(-1)?.push(run.runId);
    tasks += run.tasks;
  }
  return batches;
}

/**
 * Recovers work that nobody else will finish. It keeps nothing in memory between passes, so a
 * lost scheduler costs only time, and several can run together.
 */
export class Scheduler {
  readonly #options: SchedulerOptions;
  readonly #random: () => number;
  readonly #tracing: Tracing;
  readonly #stopping = new AbortController();
  readonly #passSeconds: (seconds: number, labels: Labels) => void;
  readonly #countRecovered: (labels: Labels) => void;
  readonly #countTimeout: (labels: Labels) => void;
  readonly #countReleased: (labels: Labels, by: number) => void;
  readonly #countInconsistency: (labels: Labels) => void;
  readonly #countFiring: (labels: Labels) => void;
  readonly #countPurged: (labels: Labels, by: number) => void;
  #lastSweepAt = 0;
  /** Undefined if the last attempt to measure failed. An old number would look like a good one. */
  #status: QueueStatus | undefined;
  #backups: BackupStatus | undefined;
  #loops: Promise<unknown> | undefined;

  constructor(options: SchedulerOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
    this.#tracing = options.tracing ?? new Tracing({ service: 'scheduler' });
    const metrics = options.metrics ?? new Metrics();
    this.#passSeconds = metrics.duration('relay_scheduler_pass_seconds', 'Time for one pass', [
      'pass',
      'result',
    ]);
    this.#countRecovered = metrics.counter(
      'relay_scheduler_recovered_attempts_total',
      'Attempts ended because their lease expired',
      ['code'],
      [{ code: 'LEASE_EXPIRED' }, { code: 'TIMEOUT' }, { code: 'REVIEW_REQUIRED' }],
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
      inconsistencies.map((problem) => ({ problem })),
    );
    this.#countFiring = metrics.counter(
      'relay_scheduler_firings_total',
      'What happened at the times of schedules. BACKLOG_FULL means that runs were lost to a limit',
      ['result'],
      firingResults.map((result) => ({ result })),
    );
    this.#countPurged = metrics.counter(
      'relay_scheduler_purged_total',
      'Old rows removed. Tasks, attempts and events go with their run and are not counted',
      ['kind'],
    );
    metrics.gauge(
      'relay_scheduler_last_sweep_timestamp_seconds',
      'When the last complete sweep ended. An old value means that recovery has stopped',
      () => this.#lastSweepAt,
    );
    const measured = (read: (status: QueueStatus) => number) => () =>
      this.#status === undefined ? NaN : read(this.#status);
    metrics.gauge(
      'relay_queue_ready_tasks',
      'Tasks that are ready, in the whole system',
      measured(({ ready }) => ready),
    );
    metrics.gauge(
      'relay_queue_active_tasks',
      'Tasks that are running, in the whole system',
      measured(({ active }) => active),
    );
    metrics.gauge(
      'relay_queue_oldest_seconds',
      'Age of the oldest task that a worker could take now. Waiting for a limit does not count',
      measured(({ oldestMs }) => oldestMs / 1_000),
    );
    const late = (kind: keyof QueueStatus['lateMs']) =>
      measured(({ lateMs }) => lateMs[kind] / 1_000)();
    metrics.gauges(
      'relay_scheduler_late_seconds',
      'How long the scheduler has left the most overdue work of each kind undone',
      'work',
      () => ({
        runs: late('runs'),
        leases: late('leases'),
        retries: late('retries'),
        schedules: late('schedules'),
      }),
    );
    // Missing where there are no backups, so that the alerts stay quiet in development.
    metrics.gauges(
      'relay_backup_age_seconds',
      'Age of the newest backup, of the last check of all backups, and of the archived log',
      'of',
      () =>
        this.#backups === undefined
          ? {}
          : Object.fromEntries(
              Object.entries(this.#backups.ageMs).map(([of, ms]) => [of, ms / 1_000]),
            ),
    );
    metrics.gauge(
      'relay_backup_damaged',
      '1 if the last check found something that cannot be restored',
      () => (this.#backups === undefined ? NaN : Number(this.#backups.damaged)),
    );
  }

  start(): void {
    const { sweepMs, reconcileMs, retentionMs, measureMs = 5_000 } = this.#options;
    this.#loops ??= Promise.all([
      this.#repeat('sweep', sweepMs, () => this.sweep()),
      this.#repeat('schedules', sweepMs, () => this.fireSchedules()),
      this.#repeat('reconciliation', reconcileMs, () => this.reconcile()),
      this.#repeat('retention', retentionMs, () => this.purge()),
      this.#repeat('measurement', measureMs, () => this.measure()),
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
      // The worker may be gone, so nobody else can show that this attempt existed.
      const span = this.#tracing.start('attempt lost', {
        parent: lease.trace,
        startedAt: lease.startedAt,
        attributes: {
          'relay.tenant_id': tenantId,
          'relay.run_id': runId,
          'relay.task_id': taskId,
          'relay.node_id': nodeId,
          'relay.attempt': attempt,
        },
      });
      const { traceId } = span;
      const log = logger.child({ tenantId, runId, taskId, nodeId, attempt, traceId });
      try {
        const recovery = recoveryFor(lease, this.#random);
        if (await queue.settleExpired(lease, recovery)) {
          this.#countRecovered({ code: recovery.error.code });
          span.set({ 'relay.result': recovery.next, 'relay.code': recovery.error.code });
          span.end({ failed: true });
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
        ({ tenantId, id }, trace) => schedules.retryFiring(tenantId, id, trace),
      );
    } finally {
      await this.#eachSchedule(
        () => schedules.dueSchedules(batch),
        async (due, trace) => {
          const cron = parseCron(due.cron);
          const plan =
            cron.ok && findTimeZone(due.timeZone) !== undefined
              ? planFiring({ ...due, cron: cron.value }, due.dueAt, due.now)
              : undefined;
          // Both were checked when they were stored, so this needs a person to look at it.
          if (plan === undefined) throw new Error('The schedule cannot be read any more');
          return schedules.fire(due, plan, trace);
        },
      );
    }
  }

  async #eachSchedule<T extends { readonly tenantId: string; readonly id: string }>(
    find: () => Promise<readonly T[]>,
    handle: (schedule: T, trace: string) => Promise<FiringResult | undefined>,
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
        const span = this.#tracing.start('schedule', {
          attributes: { 'relay.tenant_id': tenantId, 'relay.schedule_id': id },
        });
        const { traceId } = span;
        try {
          const result = await handle(schedule, span.context);
          if (result === undefined) continue;
          span.set({ 'relay.result': result });
          span.end({ failed: result === 'BACKLOG_FULL' });
          handled += 1;
          this.#countFiring({ result });
          const level = result === 'BACKLOG_FULL' ? 'error' : 'info';
          logger[level]({ tenantId, scheduleId: id, result, traceId }, 'schedule fired');
        } catch (error) {
          if (isTemporary(error)) busyTenants.add(tenantId);
          span.end({ failed: true });
          logger.error({ err: error, tenantId, scheduleId: id, traceId }, 'cannot fire a schedule');
        }
      }
      // Without progress, the next look would find the same schedules again.
      if (found.length < batch || handled === 0) return;
    }
  }

  /** Removes what is older than it must be kept: first the small things, then finished runs. */
  async purge(): Promise<void> {
    const { store, retention } = this.#options;
    for (let round = 0; round < batchesPerPass; round += 1) {
      if (this.#stopping.signal.aborted) return;
      const purged = await store.purgeExpired(retention, purgeBatch);
      for (const [kind, count] of Object.entries(purged)) this.#countPurged({ kind }, count);
      if (Math.max(...Object.values(purged)) < purgeBatch) break;
    }
    const found = await store.oldRuns(retention, purgeBatch);
    for (const [tenantId, runs] of Map.groupBy(found, (run) => run.tenantId)) {
      if (!(await this.#purgeTenant(tenantId, runs))) return;
    }
  }

  /** False means that the scheduler is stopping. */
  async #purgeTenant(tenantId: string, runs: readonly OldRun[]): Promise<boolean> {
    const { store, retention, logger } = this.#options;
    const { signal } = this.#stopping;
    let total = 0;
    for (const batchOfRuns of inBatches(runs, tasksPerPurge)) {
      if (signal.aborted) return false;
      try {
        const purged = await store.purgeRuns(tenantId, batchOfRuns, retention);
        total += purged.runs;
        this.#countPurged({ kind: 'runs' }, purged.runs);
      } catch (error) {
        // The rest of this tenant waits for the next pass. Other tenants do not.
        logger.warn({ err: error, tenantId }, 'cannot remove old runs');
        break;
      }
      await delay(purgePauseMs, undefined, { signal }).catch(() => undefined);
    }
    if (total > 0) logger.info({ tenantId, runs: total }, 'old runs removed');
    return true;
  }

  /** Reads the numbers for the metrics. */
  async measure(): Promise<void> {
    const { queue } = this.#options;
    try {
      this.#status = await queue.status();
      this.#backups = await queue.backups();
    } catch (error) {
      this.#status = undefined;
      this.#backups = undefined;
      throw error;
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
