import type { EffectClass, FailureCode, JsonObject, RetryPolicy } from '@relay/domain';

/** One attempt that a worker owns until its lease ends. */
export interface ClaimedTask {
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly handlerType: string;
  readonly handlerVersion: number;
  readonly effectClass: EffectClass;
  readonly attempt: number;
  /** Grows with every claim of the task. Kept as text because it is a 64-bit number. */
  readonly fence: string;
  /** Time left when the claim was made, measured by the database. */
  readonly leaseMs: number;
  readonly deadlineMs: number;
  /** The `traceparent` of what started the run. Null for runs of an earlier version. */
  readonly trace: string | null;
  /** Since the task became ready, or its retry was due. Includes waiting for a limit. */
  readonly waitedMs: number;
}

export interface ClaimRequest {
  readonly workerId: string;
  readonly handlers: readonly { readonly type: string; readonly version: number }[];
  readonly slots: number;
  readonly leaseMs: number;
}

/** What a worker says about itself. For people only. */
export interface WorkerReport {
  readonly workerId: string;
  /** STOPPING takes no more tasks, but some may still run. */
  readonly state: 'RUNNING' | 'STOPPING' | 'STOPPED';
  readonly slots: number;
  readonly handlers: readonly { readonly type: string; readonly version: number }[];
}

/** Stored and shown to users. */
export interface TaskFailure {
  readonly code: FailureCode | 'REVIEW_REQUIRED' | 'CANCELLED';
  readonly message: string;
  readonly effectNotPerformed?: boolean;
}

export type Completion =
  | { readonly next: 'SUCCEEDED'; readonly output: JsonObject }
  | { readonly next: 'RETRY_WAIT'; readonly error: TaskFailure; readonly delayMs: number }
  | { readonly next: 'FAILED'; readonly error: TaskFailure };

/** STALE means that the attempt lost its task and that nothing was changed. */
export type CompletionResult = 'ACCEPTED' | 'ALREADY_RECORDED' | 'STALE';

export interface TaskInput {
  readonly config: JsonObject;
  /** The input mapping, with its references not yet replaced. */
  readonly input: JsonObject;
  readonly retry: RetryPolicy;
  readonly runInput: JsonObject;
  /** Outputs of the prerequisites that the mapping refers to, by node ID. */
  readonly outputs: JsonObject;
  /** The outputs were left out, because they exceed the limit together. */
  readonly tooLarge: boolean;
}

export interface HeartbeatAnswer {
  /** CANCEL_REQUESTED also extends the lease, so that the worker can report the end. */
  readonly result: 'EXTENDED' | 'CANCEL_REQUESTED' | 'LOST';
  readonly leaseMs: number;
}

/** What a worker may do. Each method is one short transaction. */
export interface WorkQueue {
  claim(request: ClaimRequest): Promise<readonly ClaimedTask[]>;
  /** Undefined means that the attempt no longer owns the task. */
  loadInput(workerId: string, task: ClaimedTask): Promise<TaskInput | undefined>;
  heartbeat(workerId: string, task: ClaimedTask, leaseMs: number): Promise<HeartbeatAnswer>;
  complete(workerId: string, task: ClaimedTask, completion: Completion): Promise<CompletionResult>;
  report(report: WorkerReport): Promise<void>;
}
