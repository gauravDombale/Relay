import { setTimeout as delay } from 'node:timers/promises';
import type { ClaimedTask, WorkQueue } from '@relay/application';
import type { HandlerRegistry } from '@relay/task-sdk';
import { Metrics, Tracing, type Logger } from '@relay/telemetry';
import { attemptResults, runAttempt } from './attempt.ts';
import { Reporter } from './reporter.ts';

export interface WorkerOptions {
  readonly workerId: string;
  readonly queue: WorkQueue;
  readonly registry: HandlerRegistry;
  readonly logger: Logger;
  /** Tasks that may run at the same time. */
  readonly concurrency: number;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /** Shortest and longest pause between claims while there is no work. */
  readonly pollMs: { readonly min: number; readonly max: number };
  /** How long running tasks may continue after `stop`. */
  readonly drainMs: number;
  /** How often it says that it is there. */
  readonly reportMs?: number;
  readonly random?: () => number;
  readonly metrics?: Metrics;
  readonly tracing?: Tracing;
}

/** The target is 2 s. The long ones show how bad it is. */
const waitBuckets = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60, 300];

/** Claims tasks while it has free slots, and runs them. */
export class Worker {
  readonly #options: WorkerOptions;
  readonly #random: () => number;
  readonly #tracing: Tracing;
  readonly #claimSeconds: (seconds: number, labels: { readonly result: string }) => void;
  readonly #waitSeconds: (seconds: number) => void;
  readonly #countAttempt: (labels: { readonly result: string }) => void;
  readonly #reporter: Reporter;
  readonly #running = new Set<Promise<void>>();
  readonly #abandon = new AbortController();
  #stopping = false;
  #wake: (() => void) | undefined;
  #loop: Promise<void> | undefined;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#random = options.random ?? Math.random;
    this.#tracing = options.tracing ?? new Tracing({ service: 'worker' });
    const { queue, workerId, registry, concurrency, logger, reportMs = 10_000 } = options;
    this.#reporter = new Reporter({
      queue,
      report: { workerId, slots: concurrency, handlers: registry.supported },
      everyMs: reportMs,
      logger,
    });
    const metrics = options.metrics ?? new Metrics();
    this.#claimSeconds = metrics.duration('relay_worker_claim_seconds', 'Time to claim tasks', [
      'result',
    ]);
    this.#waitSeconds = metrics.duration(
      'relay_worker_dispatch_seconds',
      'Time from ready to started. Includes waiting for a limit',
      [],
      waitBuckets,
    );
    this.#countAttempt = metrics.counter(
      'relay_worker_attempts_total',
      'Attempts by result',
      ['result'],
      attemptResults.map((result) => ({ result })),
    );
    metrics.gauge('relay_worker_running_tasks', 'Tasks running now', () => this.#running.size);
    metrics.gauge('relay_worker_slots', 'Tasks that may run at once', () => options.concurrency);
  }

  start(): void {
    this.#loop ??= this.#run();
    this.#reporter.start();
  }

  /** Stops claiming, waits for running tasks, and abandons those that take too long. */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#wake?.();
    this.#reporter.stopping();
    const { drainMs, logger } = this.#options;
    // Starts before waiting for the loop, which may itself be waiting for a free slot.
    const timer = setTimeout(() => {
      logger.warn({ tasks: this.#running.size }, 'abandoning tasks that did not finish in time');
      this.#abandon.abort();
    }, drainMs);
    await this.#loop;
    await Promise.all(this.#running);
    clearTimeout(timer);
    await this.#reporter.stop();
  }

  async #run(): Promise<void> {
    const { concurrency, pollMs, logger } = this.#options;
    let pause = pollMs.min;
    while (!this.#stopping) {
      const free = concurrency - this.#running.size;
      if (free === 0) {
        await Promise.race(this.#running);
        continue;
      }
      let claimed = 0;
      try {
        claimed = await this.#claim(free);
      } catch (error) {
        logger.warn({ err: error }, 'cannot claim tasks');
      }
      if (claimed > 0) {
        pause = pollMs.min;
        continue;
      }
      // Jitter spreads the polls of many workers. A task that finishes here may have made
      // others ready, so it ends the pause early.
      if (await this.#sleep(pause * (0.5 + this.#random() / 2))) pause = pollMs.min;
      else pause = Math.min(pollMs.max, pause * 2);
    }
  }

  async #claim(slots: number): Promise<number> {
    const { queue, workerId, registry, leaseMs } = this.#options;
    const claimedAt = performance.now();
    let result = 'failed';
    let tasks: readonly ClaimedTask[];
    try {
      tasks = await queue.claim({ workerId, handlers: registry.supported, slots, leaseMs });
      result = tasks.length > 0 ? 'claimed' : 'empty';
    } finally {
      this.#claimSeconds((performance.now() - claimedAt) / 1_000, { result });
    }
    for (const task of tasks) {
      this.#waitSeconds(task.waitedMs / 1_000);
      this.#execute(task, claimedAt);
    }
    return tasks.length;
  }

  #execute(task: ClaimedTask, claimedAt: number): void {
    const attempt = runAttempt(task, claimedAt, {
      ...this.#options,
      shutdown: this.#abandon.signal,
      random: this.#random,
      tracing: this.#tracing,
    }).then((result) => {
      this.#countAttempt({ result });
      this.#running.delete(attempt);
      this.#wake?.();
    });
    this.#running.add(attempt);
  }

  /** Resolves with true if something ended the pause early. */
  async #sleep(ms: number): Promise<boolean> {
    if (this.#stopping) return true;
    const controller = new AbortController();
    this.#wake = () => {
      controller.abort();
    };
    try {
      await delay(ms, undefined, { signal: controller.signal });
      return false;
    } catch {
      return true;
    } finally {
      this.#wake = undefined;
    }
  }
}
