export type JsonRecord = Readonly<Record<string, unknown>>;

/** The part of the logger that handlers may use. Everything written is redacted. */
export interface TaskLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

export interface TaskContext {
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly nodeId: string;
  /** Counts from 1. */
  readonly attempt: number;
  /** Checked against the handler's schema when the workflow was published. */
  readonly config: JsonRecord;
  /**
   * Identical for every attempt of this task. Pass it to the provider, so that a repeated
   * attempt does not repeat the effect.
   */
  readonly idempotencyKey: string;
  /** Aborted when the attempt is out of time, loses its lease or is cancelled. Stop then. */
  readonly signal: AbortSignal;
  readonly logger: TaskLogger;
}

/** Returns a JSON object. A task can run more than once, and two attempts can overlap. */
export type TaskHandler = (input: JsonRecord, context: TaskContext) => Promise<JsonRecord>;

export type TaskErrorCode = 'TRANSIENT' | 'RATE_LIMITED' | 'PERMANENT' | 'AUTH' | 'VALIDATION';

/**
 * A failure that the handler understands. Any other error counts as TRANSIENT, because its
 * cause is unknown. The message is stored and shown to users, so it must not contain secrets.
 */
export class TaskError extends Error {
  readonly code: TaskErrorCode;
  /** Set only when the external effect certainly did not happen. Allows a safe repeat. */
  readonly effectNotPerformed: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    code: TaskErrorCode,
    message: string,
    options: ErrorOptions & { effectNotPerformed?: boolean; retryAfterMs?: number } = {},
  ) {
    super(message, options);
    this.name = 'TaskError';
    this.code = code;
    this.effectNotPerformed = options.effectNotPerformed ?? false;
    this.retryAfterMs = options.retryAfterMs;
  }
}
