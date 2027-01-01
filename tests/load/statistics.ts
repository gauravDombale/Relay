/** Calculations of the load tests. Pure, so that they have tests of their own. */

const round = (value: number): number => Math.round(value * 10) / 10;

export interface Summary {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
}

/** The value that this share of all others does not exceed. */
export function percentile(sorted: readonly number[], share: number): number {
  const index = Math.max(0, Math.ceil(sorted.length * share) - 1);
  return round(sorted[index] ?? NaN);
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: percentile(sorted, 1),
  };
}

const bounds = [1, 2, 5, 10, 20, 50, 100, 200, 250, 500, 1_000, 2_000, 5_000, 10_000];

/** How many values are at most this large and larger than the bound before. */
export function histogram(values: readonly number[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const value of values) {
    const bound = bounds.find((limit) => value <= limit);
    const name = bound === undefined ? 'more' : String(bound);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** The middle of several repetitions, and how far they lie apart as a share of it. */
export function spread(values: readonly number[]): { median: number; min: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  const median =
    sorted.length % 2 === 1
      ? (sorted[Math.floor(middle)] ?? NaN)
      : ((sorted[middle - 1] ?? NaN) + (sorted[middle] ?? NaN)) / 2;
  return { median: round(median), min: round(sorted[0] ?? NaN), max: round(sorted.at(-1) ?? NaN) };
}

/** One number from a page of Prometheus metrics. All labels must be given as they are written. */
export function metric(page: string, name: string): number {
  const line = page.split('\n').find((text) => text.startsWith(`${name} `));
  if (line === undefined) throw new Error(`there is no metric ${name}`);
  return Number(line.slice(name.length + 1).split(' ')[0]);
}

/** Bytes that macOS moved between memory and disk since it started, from `vm_stat`. */
export function swappedBytes(text: string): number {
  const size = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = ['Swapins', 'Swapouts'].map((name) =>
    Number(new RegExp(`^${name}:\\s+(\\d+)\\.`, 'm').exec(text)?.[1]),
  );
  const bytes = pages.reduce((sum, count) => sum + count, 0) * size;
  if (!Number.isFinite(bytes)) throw new Error('vm_stat wrote something unexpected');
  return bytes;
}

/** Seconds of processor time and bytes of memory by process ID, from `ps -o pid=,time=,rss=`. */
export function processUse(text: string): Map<number, { cpu: number; memory: number }> {
  const found = new Map<number, { cpu: number; memory: number }>();
  for (const line of text.trim().split('\n')) {
    const [pid = '', time = '', rss = ''] = line.trim().split(/\s+/);
    // Hours or days come first if there are any: 1-02:03:04 on Linux, 3:04.56 on macOS.
    const [clock = '', days = '0'] = time.split('-').reverse();
    const cpu = clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
    found.set(Number(pid), { cpu: cpu + Number(days) * 86_400, memory: Number(rss) * 1_024 });
  }
  return found;
}

export interface Conditions {
  /** Share of the processor that other programs used before anything started. */
  readonly busyBefore: number;
  /** The same while measuring, by all programs together. */
  readonly busyDuring: number;
  readonly swappedMb: number;
  /** How late the generator sent its requests, in ms. */
  readonly lateness: Summary;
  readonly notSent: number;
  readonly onBattery: boolean;
}

/** Reasons not to trust a result, or to read it differently. */
export function warnings(conditions: Conditions): string[] {
  const { busyBefore, busyDuring, swappedMb, lateness, notSent, onBattery } = conditions;
  const percent = (share: number) => `${Math.round(share * 100)}%`;
  return [
    busyBefore > 0.2 && `other programs used ${percent(busyBefore)} of the processor before`,
    busyDuring > 0.9 && `the processor was ${percent(busyDuring)} busy, so it is the limit`,
    swappedMb > 50 && `the system moved ${Math.round(swappedMb)} MB between memory and disk`,
    lateness.p99 > 20 && `the generator was late: ${lateness.p99} ms at p99`,
    notSent > 0 && `the generator did not send ${notSent} requests, because too many were open`,
    onBattery && 'the computer ran on its battery',
  ].filter((text) => text !== false);
}
