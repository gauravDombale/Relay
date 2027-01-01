import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from '@prometheus-io/client';

/**
 * Values must come from a small, fixed set, because each combination is stored separately.
 * Never use tenant, run or task IDs: they also must not leave through a metrics page.
 */
export type Labels<T = string> = Readonly<Record<string, T>>;

const durationBuckets = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** The numbers of one process. The only place that knows the Prometheus library. */
export class Metrics {
  readonly #registry = new Registry();

  /** Adds the version, and memory, CPU and event loop numbers. */
  observeProcess(version: string): void {
    collectDefaultMetrics({ register: this.#registry });
    this.gauges('relay_build_info', 'Always 1. The label names the release', 'version', () => ({
      [version]: 1,
    }));
  }

  /**
   * Returns a function that counts one event, or `by` events. Name the labels in `known` that are
   * known from the start. They begin at 0, so that the first event is already seen as an increase.
   */
  counter(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    known: readonly Labels[] = [],
  ): (labels?: Labels, by?: number) => void {
    const counter = new Counter({
      name,
      help,
      labelNames: [...labelNames],
      registers: [this.#registry],
    });
    for (const labels of known) counter.inc({ ...labels }, 0);
    return (labels = {}, by = 1) => {
      counter.inc({ ...labels }, by);
    };
  }

  /** Returns a function that records one duration in seconds. */
  duration(
    name: string,
    help: string,
    labelNames: readonly string[] = [],
    buckets: readonly number[] = durationBuckets,
  ): (seconds: number, labels?: Labels) => void {
    const histogram = new Histogram({
      name,
      help,
      labelNames: [...labelNames],
      buckets: [...buckets],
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

  /** As `gauge`, for several values that differ in one label. */
  gauges(name: string, help: string, label: string, read: () => Labels<number>): void {
    new Gauge({
      name,
      help,
      labelNames: [label],
      registers: [this.#registry],
      collect() {
        this.reset(); // A label that is gone must not keep its last value.
        for (const [key, value] of Object.entries(read())) this.set({ [label]: key }, value);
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
