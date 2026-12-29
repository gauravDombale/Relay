'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { isSignedOut, isTemporary } from '../api/client.ts';
import { sleep, visible } from '../lib/browser-waits.ts';
import { poll } from '../lib/poll.ts';

export interface Polled<T> {
  readonly data: T | undefined;
  /** Set while the last request failed. Older data stays visible. */
  readonly error: unknown;
}

export interface Reloadable<T> extends Polled<T> {
  /** Asks again now. What is on the page stays until the answer is here. */
  readonly reload: () => void;
}

/**
 * Loads now and then again until the data is final. `load` and `isFinal` must be stable: a new
 * function starts over with empty data.
 */
export function usePolling<T>(
  load: (previous: T | undefined, signal: AbortSignal) => Promise<T>,
  isFinal: (data: T) => boolean,
  intervalMs: number,
): Reloadable<T> {
  const router = useRouter();
  const [state, setState] = useState<Polled<T>>({ data: undefined, error: undefined });
  const [round, setRound] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void poll<T>({
      load,
      isFinal,
      isTemporary,
      intervalMs,
      sleep,
      visible,
      signal: controller.signal,
      onData: (data) => {
        setState({ data, error: undefined });
      },
      onError: (error) => {
        if (isSignedOut(error)) router.replace('/sign-in');
        else setState((current) => ({ data: current.data, error }));
      },
    });
    return () => {
      controller.abort();
    };
    // A new round also ends the request on its way, so an older answer cannot replace a newer one.
  }, [load, isFinal, intervalMs, router, round]);
  const reload = useCallback(() => {
    setRound((current) => current + 1);
  }, []);
  return { ...state, reload };
}
