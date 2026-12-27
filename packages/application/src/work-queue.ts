import type { EffectClass, FailureCode, JsonObject } from '@relay/domain';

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
}

export interface ClaimRequest {
  readonly workerId: string;
  readonly handlers: readonly { readonly type: string; readonly version: number }[];
  readonly slots: number;
  readonly leaseMs: number;
}

/** Stored and shown to users. */
export interface TaskFailure {
  readonly code: FailureCode | 'REVIEW_REQUIRED';
  readonly message: string;
  readonly effectNotPerformed?: boolean;
}

export type Completion =
  | { readonly next: 'SUCCEEDED'; readonly output: JsonObject }
  | { readonly next: 'RETRY_WAIT'; readonly error: TaskFailure; readonly delayMs: number }
  | { readonly next: 'FAILED'; readonly error: TaskFailure };

/** STALE means that the attempt lost its task and that nothing was changed. */
export type CompletionResult = 'ACCEPTED' | 'ALREADY_RECORDED' | 'STALE';

/** What a worker may do. Each method is one short transaction. */
export interface WorkQueue {
  claim(request: ClaimRequest): Promise<readonly ClaimedTask[]>;
  complete(workerId: string, task: ClaimedTask, completion: Completion): Promise<CompletionResult>;
}
