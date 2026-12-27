'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { isSignedOut, isTemporary } from '../api/client.ts';
import { poll } from '../lib/poll.ts';

export interface Polled<T> {
  readonly data: T | undefined;
  /** Set while the last request failed. Older data stays visible. */
  readonly error: unknown;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}

function visible(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const check = () => {
      if (document.hidden && !signal.aborted) return;
      document.removeEventListener('visibilitychange', check);
      signal.removeEventListener('abort', check);
      resolve();
    };
    document.addEventListener('visibilitychange', check);
    signal.addEventListener('abort', check);
    check();
  });
}

/**
 * Loads now and then again until the data is final. `load` and `isFinal` must be stable: a new
 * function starts over with empty data.
 */
export function usePolling<T>(
  load: (previous: T | undefined, signal: AbortSignal) => Promise<T>,
  isFinal: (data: T) => boolean,
  intervalMs: number,
): Polled<T> {
  const router = useRouter();
  const [state, setState] = useState<Polled<T>>({ data: undefined, error: undefined });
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
  }, [load, isFinal, intervalMs, router]);
  return state;
}
