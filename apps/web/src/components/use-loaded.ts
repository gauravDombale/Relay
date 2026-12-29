'use client';

import { useCallback } from 'react';
import { usePolling, type Polled } from './use-polling.ts';

const once = () => true;

/** Loads once, and asks again only while Relay does not answer. `load` must be stable. */
export function useLoaded<T>(load: (signal: AbortSignal) => Promise<T>): Polled<T> {
  const ask = useCallback((_: T | undefined, signal: AbortSignal) => load(signal), [load]);
  return usePolling(ask, once, 2_000);
}
