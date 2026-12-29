import type { WorkerReport, WorkQueue } from '@relay/application';
import type { Logger } from '@relay/telemetry';

export interface ReporterOptions {
  readonly queue: Pick<WorkQueue, 'report'>;
  readonly report: Omit<WorkerReport, 'state'>;
  readonly everyMs: number;
  readonly logger: Logger;
}

/**
 * Tells people that this worker is there. The work never waits for it, and a report that fails is
 * only logged. One report at a time, so an older state never follows a newer one.
 */
export class Reporter {
  readonly #options: ReporterOptions;
  #state: WorkerReport['state'] = 'RUNNING';
  #wake: (() => void) | undefined;
  #loop: Promise<void> | undefined;

  constructor(options: ReporterOptions) {
    this.#options = options;
  }

  start(): void {
    this.#loop ??= this.#run();
  }

  /** No more tasks are claimed, but some may still run. */
  stopping(): void {
    this.#change('STOPPING');
  }

  /** Resolves when the last report was sent, or has failed. */
  async stop(): Promise<void> {
    this.#change('STOPPED');
    await this.#loop;
  }

  #change(state: WorkerReport['state']): void {
    this.#state = state;
    this.#wake?.();
  }

  async #run(): Promise<void> {
    const { queue, report, logger } = this.#options;
    let failing = false;
    for (;;) {
      const state = this.#state;
      try {
        await queue.report({ ...report, state });
        failing = false;
      } catch (error) {
        // Once per outage. The claims that fail at the same time are logged as well.
        if (!failing) logger.warn({ err: error }, 'cannot report the state of this worker');
        failing = true;
      }
      if (state === 'STOPPED') return;
      await this.#pause(state);
    }
  }

  /** Ends early when the state changes, also if that happened during the last report. */
  async #pause(reported: WorkerReport['state']): Promise<void> {
    if (this.#state !== reported) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.#options.everyMs);
      this.#wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.#wake = undefined;
  }
}
