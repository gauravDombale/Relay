import { isRunEvent, type RunEvent } from './events.ts';
import type { StreamHandlers } from './follow.ts';

/** The server sends a heartbeat every 15 s. Without any, the connection is dead but looks open. */
const silentMs = 40_000;

/** Listens to a run's events after `after`, until the signal is aborted or the stream ends. */
export function openEventStream(
  { tenantId, runId }: { readonly tenantId: string; readonly runId: string },
  after: string,
  { onNews, onEnd }: StreamHandlers<RunEvent>,
  signal: AbortSignal,
): void {
  const base = `/api/v1/tenants/${tenantId}/runs/${runId}/events/stream`;
  const source = new EventSource(`${base}?after=${encodeURIComponent(after)}`);
  let opened = false;
  let silence: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    clearTimeout(silence);
    source.close();
    document.removeEventListener('visibilitychange', onVisibility);
    signal.removeEventListener('abort', close);
  };
  const finish = (reason: Parameters<typeof onEnd>[0]) => {
    close();
    onEnd(reason);
  };
  const alive = () => {
    clearTimeout(silence);
    silence = setTimeout(() => {
      finish('LOST');
    }, silentMs);
  };
  // A page that nobody sees gives its place back. A browser has few connections, too.
  const onVisibility = () => {
    if (document.hidden) finish('HIDDEN');
  };
  source.onopen = () => {
    opened = true;
    alive();
  };
  source.onmessage = ({ data }: MessageEvent<unknown>) => {
    alive();
    const event = readEvent(data);
    if (event === undefined) finish('LOST');
    else onNews(event);
  };
  source.addEventListener('heartbeat', alive);
  source.addEventListener('end', () => {
    finish('FINISHED');
  });
  source.addEventListener('resync', () => {
    finish('RESYNC');
  });
  // The browser would connect again by itself, but without showing that something is wrong.
  source.onerror = () => {
    finish(opened ? 'LOST' : 'REFUSED');
  };
  document.addEventListener('visibilitychange', onVisibility);
  signal.addEventListener('abort', close);
  alive();
}

function readEvent(data: unknown): RunEvent | undefined {
  if (typeof data !== 'string') return undefined;
  try {
    const value: unknown = JSON.parse(data);
    return isRunEvent(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
