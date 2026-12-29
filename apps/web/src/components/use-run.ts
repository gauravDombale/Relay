'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { isSignedOut, isTemporary } from '../api/client.ts';
import { sleep, visible } from '../lib/browser-waits.ts';
import { openEventStream } from '../lib/event-stream.ts';
import type { RunEvent } from '../lib/events.ts';
import { follow } from '../lib/follow.ts';
import { loadRun, updateRun, type RunView } from '../lib/run-view.ts';
import type { Polled } from './use-polling.ts';

/** Follows a run until it has finished. */
export function useRun(tenantId: string, runId: string): Polled<RunView> {
  const router = useRouter();
  const [state, setState] = useState<Polled<RunView>>({ data: undefined, error: undefined });
  useEffect(() => {
    const path = { tenantId, runId };
    const controller = new AbortController();
    void follow<RunView, RunEvent>({
      load: (previous, signal) => loadRun(path, previous, signal),
      update: (current, news, signal) => updateRun(path, current, news, signal),
      open: (current, handlers, signal) => {
        openEventStream(path, current.events.at(-1)?.seq ?? '0', handlers, signal);
      },
      isFinal: (view) => view.isFinal,
      isTemporary,
      intervalMs: 2_000,
      refusedMs: 30_000,
      now: () => performance.now(),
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
  }, [tenantId, runId, router]);
  return state;
}

/** The server's time now, counted on from its last answer. Stands still unless `running`. */
export function useServerTime(answeredAt: number, running: boolean): number {
  const [now, setNow] = useState(answeredAt);
  useEffect(() => {
    setNow(answeredAt);
    if (!running) return undefined;
    const start = performance.now();
    const timer = setInterval(() => {
      setNow(answeredAt + performance.now() - start);
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [answeredAt, running]);
  return now;
}
