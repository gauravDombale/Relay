import { duration } from './format.ts';
import { isObject } from './json.ts';

export interface RunEvent {
  readonly seq: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: string;
}

export const isRunEvent = (value: unknown): value is RunEvent =>
  isObject(value) &&
  typeof value['seq'] === 'string' &&
  typeof value['type'] === 'string' &&
  typeof value['at'] === 'string' &&
  isObject(value['payload']);

export interface TaskEvent {
  readonly taskId: string;
  readonly nodeId: string;
  readonly attempt: number | undefined;
  readonly workerId: string | undefined;
  readonly outcome: string | undefined;
  readonly code: string | undefined;
  readonly delayMs: number | undefined;
}

/** Reads the parts of a task's event. The payload is unknown data, so every field is checked. */
export function taskEvent({ payload }: RunEvent): TaskEvent | undefined {
  const text = (name: string) => {
    const value = payload[name];
    return typeof value === 'string' ? value : undefined;
  };
  const number = (name: string) => {
    const value = payload[name];
    return typeof value === 'number' ? value : undefined;
  };
  const taskId = text('taskId');
  if (taskId === undefined) return undefined;
  return {
    taskId,
    nodeId: text('nodeId') ?? taskId,
    attempt: number('attempt'),
    workerId: text('workerId'),
    outcome: text('outcome'),
    code: text('code'),
    delayMs: number('delayMs'),
  };
}

/** Enough of a worker's ID to tell two apart. */
export const shortId = (id: string): string => id.slice(0, 8);

const runEvents: Readonly<Record<string, string>> = {
  RUN_CREATED: 'Run accepted',
  RUN_STARTED: 'Run started',
  RUN_PAUSED: 'Run paused. Running tasks may finish',
  RUN_RESUMED: 'Run resumed',
  RUN_CANCELLING: 'Cancel requested',
  RUN_SUCCEEDED: 'Run succeeded',
  RUN_FAILED: 'Run failed',
  RUN_CANCELLED: 'Run cancelled',
};

function ending(event: TaskEvent): string {
  const attempt = `attempt ${event.attempt ?? '?'}`;
  if (event.outcome === 'LEASE_EXPIRED') {
    return `${attempt} was lost: its worker stopped renewing its lease`;
  }
  if (event.outcome === 'TIMEOUT') return `${attempt} ran out of time`;
  return `${attempt} failed${event.code === undefined ? '' : ` (${event.code})`}`;
}

/** One plain sentence. An event this version does not know keeps its own name. */
export function describeEvent(event: RunEvent): string {
  const task = taskEvent(event);
  if (task === undefined) {
    if (event.type === 'RUN_CREATED' && event.payload['mode'] === 'FULL') {
      return 'Run accepted, to repeat an earlier run from the start';
    }
    if (event.type === 'RUN_CREATED' && event.payload['mode'] === 'FROM_FAILED') {
      return 'Run accepted, to run what did not succeed in an earlier run';
    }
    return runEvents[event.type] ?? event.type;
  }
  const { nodeId } = task;
  switch (event.type) {
    case 'TASK_IMPORTED':
      return `${nodeId}: already succeeded in the earlier run, so its output is used again`;
    case 'TASK_READY':
      return `${nodeId}: ready to run`;
    case 'TASK_STARTED': {
      const worker = task.workerId === undefined ? '' : ` on worker ${shortId(task.workerId)}`;
      return `${nodeId}: attempt ${task.attempt ?? '?'} started${worker}`;
    }
    case 'TASK_RETRY_SCHEDULED':
      return `${nodeId}: ${ending(task)}. Next attempt due in ${duration(task.delayMs ?? 0)}`;
    case 'TASK_SUCCEEDED':
      return `${nodeId}: succeeded on attempt ${task.attempt ?? '?'}`;
    case 'TASK_FAILED':
      return `${nodeId}: ${ending(task)}. No attempts follow`;
    case 'TASK_SKIPPED':
      return `${nodeId}: skipped, because a task it depends on failed`;
    case 'TASK_CANCELLED':
      return `${nodeId}: cancelled`;
    default:
      return `${nodeId}: ${event.type}`;
  }
}
