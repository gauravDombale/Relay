export interface PollOptions<T> {
  /** Gets the previous result, so that it can ask only for what is new. */
  readonly load: (previous: T | undefined, signal: AbortSignal) => Promise<T>;
  readonly onData: (data: T) => void;
  readonly onError: (error: unknown) => void;
  /** True when nothing can change any more. */
  readonly isFinal: (data: T) => boolean;
  /** False when asking again cannot help, for example without access. */
  readonly isTemporary: (error: unknown) => boolean;
  readonly intervalMs: number;
  /** Ends early when the signal is aborted. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Waits while nobody can see the page. */
  readonly visible: (signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

export const requestTimeoutMs = 10_000;
export const longestDelayMs = 30_000;

/** Asks again and again, one request at a time, until the result is final. */
export async function poll<T>(options: PollOptions<T>): Promise<void> {
  const { signal } = options;
  let previous: T | undefined;
  let failures = 0;
  while (!signal.aborted) {
    try {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
      const data = await options.load(previous, limit);
      if (isAborted(signal)) return;
      previous = data;
      failures = 0;
      options.onData(data);
      if (options.isFinal(data)) return;
    } catch (error) {
      if (isAborted(signal)) return;
      failures += 1;
      options.onError(error);
      if (!options.isTemporary(error)) return;
    }
    await options.sleep(Math.min(options.intervalMs * 2 ** failures, longestDelayMs), signal);
    await options.visible(signal);
  }
}

// A function, because TypeScript assumes that `aborted` cannot change during an await.
const isAborted = (signal: AbortSignal): boolean => signal.aborted;
