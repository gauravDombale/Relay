import { taskEvent, type RunEvent } from './events.ts';

/** One attempt at a task. `end` is null while it runs. */
export interface Attempt {
  readonly number: number;
  readonly workerId: string | undefined;
  readonly start: number;
  readonly end: number | null;
  /** RUNNING until the engine records another outcome. */
  readonly outcome: string;
  readonly code: string | undefined;
}

/** Time in which the task could not run yet: it waited for a worker or for its next attempt. */
export interface Wait {
  readonly start: number;
  readonly end: number | null;
}

export interface Lane {
  readonly taskId: string;
  readonly nodeId: string;
  readonly attempts: readonly Attempt[];
  readonly waits: readonly Wait[];
}

/** Rebuilds what happened to each task from the run's events alone. */
export function buildLanes(
  tasks: readonly { readonly id: string; readonly nodeId: string; readonly state: string }[],
  events: readonly RunEvent[],
): Lane[] {
  const created = events.find(({ type }) => type === 'RUN_CREATED');
  const byTask = Map.groupBy(events, (event) => taskEvent(event)?.taskId);
  return tasks.map(({ id, nodeId, state }) => {
    const attempts: Attempt[] = [];
    const waits: Wait[] = [];
    // Tasks without parents are ready from the start and get no event of their own.
    const own = byTask.get(id) ?? [];
    const first = own.find(({ type }) => type === 'TASK_READY' || type === 'TASK_STARTED');
    const readyAtOnce = first === undefined ? state === 'READY' : first.type === 'TASK_STARTED';
    let waiting = readyAtOnce && created !== undefined ? Date.parse(created.at) : null;
    for (const event of own) {
      const at = Date.parse(event.at);
      const details = taskEvent(event);
      if (waiting !== null && event.type !== 'TASK_READY') {
        waits.push({ start: waiting, end: at });
        waiting = null;
      }
      if (event.type === 'TASK_STARTED') {
        attempts.push({
          number: details?.attempt ?? attempts.length + 1,
          workerId: details?.workerId,
          start: at,
          end: null,
          outcome: 'RUNNING',
          code: undefined,
        });
        continue;
      }
      const current = attempts.at(-1);
      if (current?.end === null && event.type !== 'TASK_READY') {
        const outcome = details?.outcome ?? event.type.replace('TASK_', '');
        attempts[attempts.length - 1] = { ...current, end: at, outcome, code: details?.code };
      }
      if (event.type === 'TASK_READY' || event.type === 'TASK_RETRY_SCHEDULED') waiting ??= at;
    }
    if (waiting !== null) waits.push({ start: waiting, end: null });
    return { taskId: id, nodeId, attempts, waits };
  });
}

/** Where a piece of time is drawn, in percent of the whole. */
export function place(
  piece: { readonly start: number; readonly end: number | null },
  from: number,
  to: number,
): { left: number; width: number } {
  const span = Math.max(1, to - from);
  const percent = (time: number) => Math.min(100, Math.max(0, ((time - from) / span) * 100));
  const left = percent(piece.start);
  return { left, width: Math.max(0, percent(piece.end ?? to) - left) };
}
