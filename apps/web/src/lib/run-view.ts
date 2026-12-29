import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { readTasks } from './definition.ts';
import type { RunEvent } from './events.ts';
import type { GraphTask } from './graph.ts';
import { isFinished } from './status.ts';

type Answer<P extends keyof paths> = paths[P] extends {
  get: { responses: { 200: { content: { 'application/json': infer T } } } };
}
  ? T
  : never;
type Run = Answer<'/api/v1/tenants/{tenantId}/runs/{runId}'>;
type RunTask = Answer<'/api/v1/tenants/{tenantId}/runs/{runId}/tasks'>['items'][number];

interface RunPath {
  readonly tenantId: string;
  readonly runId: string;
}

const eventsPerPage = '100';
/** More than a run with the most tasks and a few attempts each can add between two polls. */
const pagesPerPoll = 20;

/**
 * Loads a run. The run is read first: if it has finished, nothing changes any more, so the tasks
 * and events read after it are complete.
 */
export async function loadRun(
  { tenantId, runId }: RunPath,
  previous: Pick<RunView, 'events' | 'graph'> | undefined,
  signal: AbortSignal,
): Promise<RunView> {
  const params = { path: { tenantId, runId } };
  const { run, serverTime, tasks } = await loadState({ tenantId, runId }, signal);
  const events: RunEvent[] = [...(previous?.events ?? [])];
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
    run,
    tasks,
    // A published version never changes, so it is read once.
    graph: previous?.graph ?? (await loadGraph(tenantId, run, signal)),
    events,
    serverTime,
    isFinal: isFinished(run.status) && !hasMore,
  };
}

/**
 * Adds events from the stream and reads the state that they led to. Never final: the stream says
 * when the run has ended, and then `loadRun` makes sure that nothing is missing.
 */
export async function updateRun(
  path: RunPath,
  current: RunView,
  news: readonly RunEvent[],
  signal: AbortSignal,
): Promise<RunView> {
  const last = BigInt(current.events.at(-1)?.seq ?? '0');
  const added = news.filter(({ seq }) => BigInt(seq) > last);
  const { run, serverTime, tasks } = await loadState(path, signal);
  const events = [...current.events, ...added];
  return { run, tasks, serverTime, events, graph: current.graph, isFinal: false };
}

async function loadState({ tenantId, runId }: RunPath, signal: AbortSignal) {
  const params = { path: { tenantId, runId } };
  const run = await answer(api.GET('/api/v1/tenants/{tenantId}/runs/{runId}', { params, signal }));
  const tasks = await answer(
    api.GET('/api/v1/tenants/{tenantId}/runs/{runId}/tasks', { params, signal }),
  );
  return { run: run.data, serverTime: run.serverTime, tasks: tasks.data.items };
}

export interface RunView {
  readonly run: Run;
  readonly tasks: readonly RunTask[];
  readonly graph: readonly GraphTask[];
  readonly events: readonly RunEvent[];
  readonly serverTime: number;
  readonly isFinal: boolean;
}

async function loadGraph(
  tenantId: string,
  { workflowId, version }: Run,
  signal: AbortSignal,
): Promise<readonly GraphTask[]> {
  const path = { tenantId, workflowId, version: String(version) };
  const { data } = await answer(
    api.GET('/api/v1/tenants/{tenantId}/workflows/{workflowId}/versions/{version}', {
      params: { path },
      signal,
    }),
  );
  return readTasks(data.definition) ?? [];
}

/** No worker will take a ready task of a paused run, so "waiting for a worker" would mislead. */
export function shownState(task: RunTask | undefined, paused: boolean): string {
  if (task === undefined) return '';
  if (task.imported) return 'IMPORTED';
  if (paused && task.state === 'READY') return 'PAUSED';
  return task.held ? 'HELD' : task.state;
}
