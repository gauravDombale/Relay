import { setTimeout as delay } from 'node:timers/promises';
import {
  ApplicationError,
  type ClaimedTask,
  type Completion,
  type TaskFailure,
  type TaskInput,
  type WorkQueue,
} from '@relay/application';
import {
  decideRetry,
  isJson,
  isJsonObject,
  limits,
  resolveInput,
  type Failure,
  type JsonObject,
} from '@relay/domain';
import { TaskError, type HandlerRegistry } from '@relay/task-sdk';
import { redactText, type Logger, type Span, type Tracing } from '@relay/telemetry';

export interface AttemptOptions {
  readonly workerId: string;
  readonly queue: WorkQueue;
  readonly registry: HandlerRegistry;
  readonly logger: Logger;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /** Aborted when the process gives up waiting for running tasks. */
  readonly shutdown: AbortSignal;
  readonly random: () => number;
  readonly tracing: Tracing;
}

/** ABANDONED and LOST attempts are recovered by the scheduler. */
export const attemptResults = [
  'SUCCEEDED',
  'RETRY_WAIT',
  'FAILED',
  'CANCELLED',
  'STALE',
  'ABANDONED',
  'LOST',
  'ERROR',
] as const;
export type AttemptResult = (typeof attemptResults)[number];

/** Why the handler was told to stop. */
type StopReason = 'LEASE_ENDED' | 'CANCELLED' | 'SHUTDOWN';

const maxMessage = 1_000;
const databaseRetryMs = 200;
const minHeartbeatMs = 50;
const bytesOf = (value: JsonObject): number => Buffer.byteLength(JSON.stringify(value));

/** An expected end of the attempt, before or instead of a handler result. */
class Rejected extends Error {
  readonly failure: Failure;

  constructor(code: Failure['code'], message: string) {
    super(message);
    this.failure = { code };
  }
}

/** Keeps the lease alive, and stops the handler when the lease ends for any reason. */
class Lease {
  readonly #task: ClaimedTask;
  readonly #options: AttemptOptions;
  readonly #controller = new AbortController();
  readonly #finished = new AbortController();
  #endsAt: number;
  #timer: NodeJS.Timeout | undefined;
  #reason: StopReason | undefined;

  constructor(task: ClaimedTask, claimedAt: number, options: AttemptOptions) {
    this.#task = task;
    this.#options = options;
    // Counted from before the claim was sent, so this never ends later than in the database.
    this.#endsAt = claimedAt + task.leaseMs;
    this.#watchEnd();
    options.shutdown.addEventListener('abort', this.#onShutdown, { once: true });
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  get stopped(): StopReason | undefined {
    return this.#reason;
  }

  /** True while the database would still accept a result. */
  get isHeld(): boolean {
    return performance.now() < this.#endsAt && this.#reason !== 'LEASE_ENDED';
  }

  readonly #onShutdown = (): void => {
    this.#stop('SHUTDOWN');
  };

  #stop(reason: StopReason): void {
    this.#reason ??= reason;
    this.#controller.abort(new Error(`The attempt was stopped: ${reason}`));
  }

  #watchEnd(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(
      () => {
        this.#stop('LEASE_ENDED');
      },
      Math.max(0, this.#endsAt - performance.now()),
    );
  }

  /** Runs until `finish`. Never throws. */
  async keepAlive(): Promise<void> {
    const { queue, workerId, leaseMs, heartbeatMs, logger } = this.#options;
    const { signal } = this.#finished;
    for (;;) {
      // Sooner when little time is left, after a slow claim or a failed heartbeat.
      const pause = Math.min(heartbeatMs, (this.#endsAt - performance.now()) / 2);
      await delay(Math.max(minHeartbeatMs, pause), undefined, { signal }).catch(() => undefined);
      if (signal.aborted || !this.isHeld) return;
      const sentAt = performance.now();
      try {
        const answer = await queue.heartbeat(workerId, this.#task, leaseMs);
        if (answer.result === 'LOST') {
          this.#stop('LEASE_ENDED');
          return;
        }
        this.#endsAt = sentAt + answer.leaseMs;
        this.#watchEnd();
        if (answer.result === 'CANCEL_REQUESTED') this.#stop('CANCELLED');
      } catch (error) {
        // Keep trying. If the database stays away, the timer stops the handler in time.
        logger.warn({ err: error }, 'heartbeat failed');
      }
    }
  }

  finish(): void {
    clearTimeout(this.#timer);
    this.#finished.abort();
    this.#options.shutdown.removeEventListener('abort', this.#onShutdown);
  }
}

function readInput(loaded: TaskInput): JsonObject {
  if (loaded.tooLarge) {
    throw new Rejected('INPUT_TOO_LARGE', 'The referenced outputs are too large together');
  }
  const resolved = resolveInput(loaded.input, {
    runInput: loaded.runInput,
    outputs: new Map(Object.entries(loaded.outputs)),
  });
  if (!resolved.ok) {
    throw new Rejected(resolved.code, `The value for input field ${resolved.field} is missing`);
  }
  if (bytesOf(resolved.input) > limits.taskPayloadBytes) {
    throw new Rejected('INPUT_TOO_LARGE', `At most ${limits.taskPayloadBytes} bytes are allowed`);
  }
  return resolved.input;
}

/** Handlers are reviewed, but what they return can come from anywhere. */
function checkOutput(output: unknown): JsonObject {
  if (!isJson(output) || !isJsonObject(output)) {
    throw new Rejected('PERMANENT', 'The handler did not return a JSON object');
  }
  if (bytesOf(output) > limits.taskPayloadBytes) {
    throw new Rejected('OUTPUT_TOO_LARGE', `At most ${limits.taskPayloadBytes} bytes are allowed`);
  }
  return output;
}

/** Handlers write these for users, but may include text from a provider. */
const safeMessage = (message: string): string =>
  // Cutting can split a character, and PostgreSQL refuses the half that is left.
  redactText(message.replaceAll('\0', '')).slice(0, maxMessage).toWellFormed();

function describe(error: unknown): Failure & { readonly message: string } {
  if (error instanceof Rejected) return { ...error.failure, message: error.message };
  if (error instanceof TaskError) {
    return {
      code: error.code,
      message: safeMessage(error.message),
      effectNotPerformed: error.effectNotPerformed,
      ...(Number.isFinite(error.retryAfterMs) && error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
    };
  }
  // The text of an unexpected error may hold anything, so it goes to the redacted log only.
  return { code: 'TRANSIENT', message: 'The handler failed unexpectedly' };
}

function completionFor(
  task: ClaimedTask,
  loaded: TaskInput,
  error: unknown,
  started: boolean,
  random: () => number,
): Completion {
  const { message, ...described } = describe(error);
  // Without a handler there was no effect, so nobody has to look for one.
  const failure = started ? described : { ...described, effectNotPerformed: true };
  const decision = decideRetry(loaded.retry, task.effectClass, task.attempt, failure, random);
  const stored: TaskFailure = {
    code: decision.kind === 'retry' ? failure.code : decision.code,
    message,
    ...(failure.effectNotPerformed === true ? { effectNotPerformed: true } : {}),
  };
  return decision.kind === 'retry'
    ? { next: 'RETRY_WAIT', error: stored, delayMs: decision.delayMs }
    : { next: 'FAILED', error: stored };
}

/** For a handler that stopped because the run was cancelled. The database never repeats it. */
function stoppedByCancel(task: ClaimedTask, started: boolean): Completion {
  // Someone must find out whether the effect happened, although the run is over.
  const uncertain = started && task.effectClass === 'NON_IDEMPOTENT';
  return {
    next: 'FAILED',
    error: {
      code: uncertain ? 'REVIEW_REQUIRED' : 'CANCELLED',
      message: started
        ? 'The run was cancelled while the handler was working'
        : 'The run was cancelled before the handler started',
      ...(started ? {} : { effectNotPerformed: true }),
    },
  };
}

/**
 * Repeats a database call through short outages, while the lease lasts. Returns undefined if
 * the lease ended first. Other errors are thrown.
 */
async function whileHeld<T>(
  lease: Lease,
  logger: Logger,
  call: () => Promise<T>,
): Promise<T | undefined> {
  while (lease.isHeld) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof ApplicationError) || error.code !== 'TEMPORARILY_UNAVAILABLE') {
        throw error;
      }
      logger.warn({ err: error }, 'the database is unavailable');
      await delay(databaseRetryMs);
    }
  }
  return undefined;
}

const reached: ReadonlySet<AttemptResult> = new Set(['SUCCEEDED', 'CANCELLED']);

/**
 * Runs one claimed task to its end, and tells what became of it. Never throws. The returned promise
 * settles only when the handler has really stopped, so a handler that ignores its signal keeps its
 * slot. Every attempt is one span in the trace of the request that started the run.
 */
export async function runAttempt(
  task: ClaimedTask,
  claimedAt: number,
  parent: AttemptOptions,
): Promise<AttemptResult> {
  const { tenantId, runId, taskId, nodeId, attempt } = task;
  const span = parent.tracing.start(`attempt ${task.handlerType}`, {
    parent: task.trace,
    kind: 'consumer',
    attributes: {
      'relay.tenant_id': tenantId,
      'relay.run_id': runId,
      'relay.task_id': taskId,
      'relay.node_id': nodeId,
      'relay.attempt': attempt,
      'relay.handler': `${task.handlerType}@${task.handlerVersion}`,
      'relay.worker_id': parent.workerId,
    },
  });
  const { traceId } = span;
  const logger = parent.logger.child({ tenantId, runId, taskId, nodeId, attempt, traceId });
  const result = await attemptOnce(task, claimedAt, { ...parent, logger }, span);
  span.set({ 'relay.result': result });
  span.end({ failed: !reached.has(result) });
  return result;
}

async function attemptOnce(
  task: ClaimedTask,
  claimedAt: number,
  options: AttemptOptions,
  span: Span,
): Promise<AttemptResult> {
  const { tenantId, runId, taskId, nodeId, attempt } = task;
  const { queue, workerId, logger } = options;
  const lease = new Lease(task, claimedAt, options);
  const heartbeats = lease.keepAlive();
  try {
    const loaded = await whileHeld(lease, logger, () => queue.loadInput(workerId, task));
    if (loaded === undefined) {
      logger.warn('the task was lost before it started');
      return 'LOST';
    }
    let completion: Completion;
    let started = false;
    try {
      const handle = options.registry.find(task.handlerType, task.handlerVersion);
      if (handle === undefined) throw new Rejected('PERMANENT', 'The handler is not registered');
      const input = readInput(loaded);
      lease.signal.throwIfAborted();
      started = true;
      const output: unknown = await handle(input, {
        tenantId,
        runId,
        taskId,
        nodeId,
        attempt,
        config: loaded.config,
        idempotencyKey: `relay:${tenantId}:${runId}:${nodeId}`,
        signal: lease.signal,
        logger,
      });
      completion = { next: 'SUCCEEDED', output: checkOutput(output) };
    } catch (error) {
      if (lease.stopped === undefined && !(error instanceof TaskError)) {
        logger.warn({ err: error }, 'the handler failed');
      }
      // A failure that the handler understands says more than the cancellation does.
      const understood = error instanceof TaskError || error instanceof Rejected;
      completion =
        lease.stopped === 'CANCELLED' && !understood
          ? stoppedByCancel(task, started)
          : completionFor(task, loaded, error, started, options.random);
    }
    if (completion.next !== 'SUCCEEDED') span.set({ 'relay.code': completion.error.code });
    const interrupted = lease.stopped === 'SHUTDOWN' && completion.next !== 'SUCCEEDED';
    if (lease.stopped === 'LEASE_ENDED' || interrupted) {
      // Whether the work happened is unknown here. The scheduler recovers it by effect class.
      // A success that came just after the shutdown signal is known, so it is reported.
      logger.warn({ reason: lease.stopped }, 'attempt abandoned');
      return 'ABANDONED';
    }
    // Repeating this is safe: a second call is answered with ALREADY_RECORDED.
    const result = await whileHeld(lease, logger, () => queue.complete(workerId, task, completion));
    logger.info({ result: result ?? 'LEASE_ENDED', next: completion.next }, 'attempt finished');
    if (result === undefined) return 'LOST';
    if (result === 'STALE') return 'STALE';
    return lease.stopped === 'CANCELLED' ? 'CANCELLED' : completion.next;
  } catch (error) {
    logger.error({ err: error }, 'attempt failed inside the worker');
    return 'ERROR';
  } finally {
    lease.finish();
    await heartbeats;
  }
}
