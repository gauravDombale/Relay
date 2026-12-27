export const runStates = [
  'QUEUED',
  'RUNNING',
  'PAUSED',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;
export type RunState = (typeof runStates)[number];

export const taskStates = [
  'BLOCKED',
  'READY',
  'RUNNING',
  'RETRY_WAIT',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
] as const;
export type TaskState = (typeof taskStates)[number];

export const runEvents = [
  'TASK_CLAIMED',
  'PAUSE',
  'RESUME_STARTED',
  'RESUME_UNSTARTED',
  'CANCEL',
  'ALL_TASKS_SUCCEEDED',
  'ALL_TASKS_SETTLED_WITH_FAILURE',
  'ACTIVE_TASKS_SETTLED',
] as const;
export type RunEvent = (typeof runEvents)[number];

export const taskEvents = [
  'PARENTS_SUCCEEDED',
  'PARENT_DID_NOT_SUCCEED',
  'CLAIM',
  'SUCCEED',
  'FAIL_RETRYABLE',
  'FAIL_FINAL',
  'RETRY_DUE',
  'CANCEL_PENDING',
  'SETTLE_WHILE_CANCELLING',
] as const;
export type TaskEvent = (typeof taskEvents)[number];

type Table<State extends string, Event extends string> = Readonly<
  Record<State, Readonly<Partial<Record<Event, State>>>>
>;

/** The specification of run behaviour. SQL functions must agree with it. */
export const runTransitions: Table<RunState, RunEvent> = {
  QUEUED: { TASK_CLAIMED: 'RUNNING', PAUSE: 'PAUSED', CANCEL: 'CANCELLING' },
  RUNNING: {
    TASK_CLAIMED: 'RUNNING',
    PAUSE: 'PAUSED',
    CANCEL: 'CANCELLING',
    ALL_TASKS_SUCCEEDED: 'SUCCEEDED',
    ALL_TASKS_SETTLED_WITH_FAILURE: 'FAILED',
  },
  PAUSED: {
    RESUME_STARTED: 'RUNNING',
    RESUME_UNSTARTED: 'QUEUED',
    CANCEL: 'CANCELLING',
    ALL_TASKS_SUCCEEDED: 'SUCCEEDED',
    ALL_TASKS_SETTLED_WITH_FAILURE: 'FAILED',
  },
  CANCELLING: { ACTIVE_TASKS_SETTLED: 'CANCELLED' },
  SUCCEEDED: {},
  FAILED: {},
  CANCELLED: {},
};

/** The specification of task behaviour. SQL functions must agree with it. */
export const taskTransitions: Table<TaskState, TaskEvent> = {
  BLOCKED: {
    PARENTS_SUCCEEDED: 'READY',
    PARENT_DID_NOT_SUCCEED: 'SKIPPED',
    CANCEL_PENDING: 'CANCELLED',
  },
  READY: { CLAIM: 'RUNNING', CANCEL_PENDING: 'CANCELLED' },
  RUNNING: {
    SUCCEED: 'SUCCEEDED',
    FAIL_RETRYABLE: 'RETRY_WAIT',
    FAIL_FINAL: 'FAILED',
    SETTLE_WHILE_CANCELLING: 'CANCELLED',
  },
  RETRY_WAIT: { RETRY_DUE: 'READY', CANCEL_PENDING: 'CANCELLED' },
  SUCCEEDED: {},
  FAILED: {},
  SKIPPED: {},
  CANCELLED: {},
};

export const nextRunState = (state: RunState, event: RunEvent): RunState | undefined =>
  runTransitions[state][event];

export const nextTaskState = (state: TaskState, event: TaskEvent): TaskState | undefined =>
  taskTransitions[state][event];

export const isTerminalRun = (state: RunState): boolean =>
  Object.keys(runTransitions[state]).length === 0;

export const isTerminalTask = (state: TaskState): boolean =>
  Object.keys(taskTransitions[state]).length === 0;

export type RunControl = 'pause' | 'resume' | 'cancel';
export type ControlDecision =
  | { readonly kind: 'change'; readonly to: RunState }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'rejected' };

/** States in which a control has already taken effect, so repeating it is harmless. */
const alreadyDone: Readonly<Record<RunControl, readonly RunState[]>> = {
  pause: ['PAUSED'],
  resume: ['QUEUED', 'RUNNING'],
  cancel: ['CANCELLING', 'CANCELLED'],
};

export function decideControl(
  state: RunState,
  control: RunControl,
  hasStarted: boolean,
): ControlDecision {
  if (alreadyDone[control].includes(state)) return { kind: 'unchanged' };
  const events: Record<RunControl, RunEvent> = {
    pause: 'PAUSE',
    resume: hasStarted ? 'RESUME_STARTED' : 'RESUME_UNSTARTED',
    cancel: 'CANCEL',
  };
  const to = nextRunState(state, events[control]);
  return to === undefined ? { kind: 'rejected' } : { kind: 'change', to };
}
