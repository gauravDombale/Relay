import { answer, api } from '../api/client.ts';
import type { RunEvent } from './events.ts';
import { isFinished } from './status.ts';

const eventsPerPage = '100';
/** More than a run with the most tasks and a few attempts each can add between two polls. */
const pagesPerPoll = 20;

/**
 * Loads a run. The run is read first: if it has finished, nothing changes any more, so the tasks
 * and events read after it are complete.
 */
export async function loadRun(
  tenantId: string,
  runId: string,
  previousEvents: readonly RunEvent[],
  signal: AbortSignal,
) {
  const params = { path: { tenantId, runId } };
  const run = await answer(api.GET('/api/v1/tenants/{tenantId}/runs/{runId}', { params, signal }));
  const tasks = await answer(
    api.GET('/api/v1/tenants/{tenantId}/runs/{runId}/tasks', { params, signal }),
  );
  const events: RunEvent[] = [...previousEvents];
  let hasMore = true;
  for (let page = 0; hasMore && page < pagesPerPoll; page += 1) {
    const query = { after: events.at(-1)?.seq ?? '0', limit: eventsPerPage };
    const { data } = await answer(
      api.GET('/api/v1/tenants/{tenantId}/runs/{runId}/events', {
        params: { ...params, query },
        signal,
      }),
    );
    events.push(...data.items);
    hasMore = data.hasMore;
  }
  return {
    run: run.data,
    tasks: tasks.data.items,
    events,
    serverTime: run.serverTime,
    isFinal: isFinished(run.data.status) && !hasMore,
  };
}

export type RunView = Awaited<ReturnType<typeof loadRun>>;
