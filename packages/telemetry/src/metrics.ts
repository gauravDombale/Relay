import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

/**
 * Values must come from a small, fixed set, because each combination is stored separately.
 * Never use tenant, run or task IDs: they also must not leave through a metrics page.
 */
export type Labels = Readonly<Record<string, string>>;

const durationBuckets = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** The numbers of one process. The only place that knows the Prometheus library. */
export class Metrics {
  readonly #registry = new Registry();

  /** Adds memory, CPU and event loop numbers. */
  observeProcess(): void {
    collectDefaultMetrics({ register: this.#registry });
  }

  /** Returns a function that counts one event, or `by` events. */
  counter(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
  ): (labels?: Labels, by?: number) => void {
    const counter = new Counter({
      name,
      help,
      labelNames: [...labelNames],
      registers: [this.#registry],
    });
    return (labels = {}, by = 1) => {
      counter.inc({ ...labels }, by);
    };
  }

  /** Returns a function that records one duration in seconds. */
  duration(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
  ): (seconds: number, labels?: Labels) => void {
    const histogram = new Histogram({
      name,
      help,
      labelNames: [...labelNames],
      buckets: durationBuckets,
      registers: [this.#registry],
    });
    return (seconds, labels = {}) => {
      histogram.observe({ ...labels }, seconds);
    };
  }

  /** Reads the value whenever the metrics are requested. */
  gauge(name: string, help: string, read: () => number): void {
    new Gauge({
      name,
      help,
      registers: [this.#registry],
      collect() {
        this.set(read());
      },
    });
  }

  get contentType(): string {
    return this.#registry.contentType;
  }

  render(): Promise<string> {
    return this.#registry.metrics();
  }
}
