import { longestDelayMs, requestTimeoutMs } from './poll.ts';

/**
 * FINISHED: nothing more follows. RESYNC: earlier events are missing. LOST: the connection broke.
 * REFUSED: no stream was possible. HIDDEN: nobody can see the page.
 */
export type StreamEnd = 'FINISHED' | 'RESYNC' | 'LOST' | 'REFUSED' | 'HIDDEN';

export interface StreamHandlers<E> {
  readonly onNews: (event: E) => void;
  readonly onEnd: (reason: StreamEnd) => void;
}

export interface FollowOptions<T, E> {
  /** Reads everything that is not in `previous`. This alone would be enough to be correct. */
  readonly load: (previous: T | undefined, signal: AbortSignal) => Promise<T>;
  /** Adds events that arrived, and reads again what they changed. */
  readonly update: (current: T, news: readonly E[], signal: AbortSignal) => Promise<T>;
  /** Starts after the newest event in `current`. Closes when the signal is aborted. */
  readonly open: (current: T, handlers: StreamHandlers<E>, signal: AbortSignal) => void;
  readonly onData: (data: T) => void;
  readonly onError: (error: unknown) => void;
  readonly isFinal: (data: T) => boolean;
  /** False when asking again cannot help, for example without access. */
  readonly isTemporary: (error: unknown) => boolean;
  /** Between two reads while there is no stream. */
  readonly intervalMs: number;
  /** After a refusal, the time until the next try. Until then, polling does the work. */
  readonly refusedMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly visible: (signal: AbortSignal) => Promise<void>;
  readonly signal: AbortSignal;
}

/**
 * Reads, then listens for news, until the result is final. Whatever happens to the stream, the
 * next step is to read again: so a lost message can delay the page, but never make it wrong.
 */
export async function follow<T, E>(options: FollowOptions<T, E>): Promise<void> {
  const { signal, intervalMs } = options;
  const limited = () => AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
  let current: T | undefined;
  let failures = 0;
  let streamed = false;
  let noStreamBefore = -Infinity;
  while (!signal.aborted) {
    try {
      const data = await options.load(current, limited());
      if (isAborted(signal)) return;
      current = data;
      failures = 0;
      options.onData(data);
      if (options.isFinal(data)) return;
    } catch (error) {
      if (isAborted(signal)) return;
      failures += 1;
      options.onError(error);
      if (!options.isTemporary(error)) return;
    }
    const polling = failures > 0 || options.now() < noStreamBefore;
    // Also after a stream, so that a server that ends each one at once is not flooded.
    if (polling || streamed) {
      await options.sleep(Math.min(intervalMs * 2 ** failures, longestDelayMs), signal);
      await options.visible(signal);
    }
    streamed = false;
    if (polling || current === undefined || isAborted(signal)) continue;
    const { data, end } = await listen(options, current);
    if (end === 'REFUSED') noStreamBefore = options.now() + options.refusedMs;
    current = end === 'RESYNC' ? undefined : data;
    streamed = true;
    await options.visible(signal);
  }
}

/** Takes news until the stream ends. News that arrives during an update is taken together. */
async function listen<T, E>(
  options: FollowOptions<T, E>,
  start: T,
): Promise<{ readonly data: T; readonly end: StreamEnd }> {
  const own = new AbortController();
  const signal = AbortSignal.any([options.signal, own.signal]);
  let data = start;
  let news: E[] = [];
  let end: StreamEnd | undefined;
  let wake = (): void => undefined;
  const stop = () => {
    wake();
  };
  signal.addEventListener('abort', stop);
  options.open(
    start,
    {
      onNews: (event) => {
        news.push(event);
        wake();
      },
      onEnd: (reason) => {
        end ??= reason;
        wake();
      },
    },
    signal,
  );
  try {
    while (!isAborted(signal)) {
      if (news.length > 0) {
        const taken = news;
        news = [];
        const limit = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]);
        data = await options.update(data, taken, limit);
        if (!isAborted(signal)) options.onData(data);
      } else if (end === undefined) {
        await new Promise<void>((resolve) => (wake = resolve));
      } else {
        return { data, end };
      }
    }
  } catch {
    // The next read asks again, and reports the problem if it is still there.
  } finally {
    own.abort();
  }
  return { data, end: 'LOST' };
}

// A function, because TypeScript assumes that `aborted` cannot change during an await.
const isAborted = (signal: AbortSignal): boolean => signal.aborted;
