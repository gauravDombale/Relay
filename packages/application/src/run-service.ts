import {
  checkAcknowledged,
  checkRunInput,
  checkSchema,
  findJsonProblem,
  limits,
  ProblemList,
  type Problem,
  type RerunMode,
  type RunControl,
} from '@relay/domain';
import { ApplicationError, notFound } from './errors.ts';
import { authorized, type Operation, type RequestContext } from './guard.ts';
import { rolesWith, type Permission } from './identity.ts';
import { toPage, type Page, type PageRequest } from './pagination.ts';
import type {
  ControlledRun,
  FailedTask,
  CreateOperation,
  Run,
  RunEvent,
  RunFilter,
  RunSummary,
  StartedRun,
  Task,
  TaskAttempt,
  TaskSummary,
  TenantStore,
  TenantStores,
  WorkflowVersion,
} from './ports.ts';
import { hashJson } from './workflow-service.ts';

export interface EventPage {
  readonly items: readonly RunEvent[];
  readonly nextAfter: string;
  readonly hasMore: boolean;
}

export interface StartRun {
  readonly workflowId: string;
  /** Undefined means the latest version at the time of the first request. */
  readonly version?: number | undefined;
  readonly input: unknown;
  readonly idempotencyKey: string;
}

export interface Rerun {
  readonly runId: string;
  readonly mode: RerunMode;
  /** Tasks whose effect may have happened, and which the caller has checked. */
  readonly acknowledged: readonly string[];
  readonly idempotencyKey: string;
}

/** The database gives this reason to a run that passed its deadline. */
const timeoutReason = 'RUN_TIMEOUT';

const refuseInput = (problems: readonly Problem[]): ApplicationError =>
  new ApplicationError('INVALID_INPUT', 'The run input is not valid', problems);

export function checkSize(input: unknown): void {
  const problem = findJsonProblem(input);
  if (problem !== undefined) {
    throw refuseInput([{ code: 'INVALID_VALUE', path: 'input', message: problem }]);
  }
  if (Buffer.byteLength(JSON.stringify(input)) > limits.taskPayloadBytes) {
    const message = `At most ${limits.taskPayloadBytes} bytes are allowed`;
    throw refuseInput([{ code: 'LIMIT_EXCEEDED', path: 'input', message }]);
  }
}

/** The run that the same request created before. Refuses the key for any other request. */
async function knownRun(
  store: TenantStore,
  context: RequestContext,
  operation: CreateOperation,
  key: string,
  requestHash: Buffer,
): Promise<StartedRun | undefined> {
  const known = await store.findIdempotentRun(operation, context.identity.id, key);
  if (known === undefined || known.requestHash.equals(requestHash)) return known?.run;
  throw new ApplicationError(
    'IDEMPOTENCY_MISMATCH',
    'This Idempotency-Key was already used for a different request',
  );
}

function requireAcknowledged(uncertain: readonly string[], acknowledged: readonly string[]): void {
  const { missing, unneeded } = checkAcknowledged(uncertain, acknowledged);
  if (unneeded.length > 0) {
    throw new ApplicationError(
      'INVALID_INPUT',
      'Only tasks whose effect may have happened can be acknowledged',
      unneeded.map((node) => ({
        code: 'INVALID_VALUE',
        path: 'acknowledge',
        message: `${node} needs no acknowledgement in this run`,
      })),
    );
  }
  if (missing.length > 0) {
    throw new ApplicationError(
      'ACKNOWLEDGEMENT_REQUIRED',
      'The effect of some tasks may have happened. Check them, then name them in acknowledge',
      missing.map((node) => ({
        code: 'ACKNOWLEDGEMENT_REQUIRED',
        path: 'acknowledge',
        message: node,
      })),
    );
  }
}

export class RunService {
  readonly #stores: TenantStores;

  constructor(stores: TenantStores) {
    this.#stores = stores;
  }

  /** Resolves only after the run is committed. Repeating the request returns the same run. */
  async start(context: RequestContext, request: StartRun): Promise<StartedRun> {
    const { workflowId, version, input, idempotencyKey: key } = request;
    checkSize(input);
    // The client's own words, not the version they resolve to, so a retry still matches
    // after a newer version has been published.
    const requestHash = hashJson({ workflowId, version: version ?? null, input });
    const operation: Operation = {
      permission: 'run:write',
      action: 'run.start',
      resourceType: 'workflow',
      resourceId: workflowId,
    };
    const found = await authorized(this.#stores, context, operation, async (store) => {
      // Before validating, because a newer version may no longer accept the original input.
      const known = await knownRun(store, context, 'run.start', key, requestHash);
      if (known !== undefined) return { run: known };
      if ((await store.findWorkflow(workflowId)) === undefined) throw notFound('The workflow');
      if (version === undefined) {
        const latest = await store.latestVersion(workflowId);
        if (latest !== undefined) return { version: latest };
        throw new ApplicationError('NOT_PUBLISHED', 'Publish the workflow before starting it');
      }
      const exact = await store.findVersion(workflowId, version);
      if (exact === undefined) throw notFound('The workflow version');
      return { version: exact };
    });
    if (found.run !== undefined) return found.run;

    return this.#stores.startRun({
      tenantId: context.tenantId,
      actor: context.identity,
      allowedRoles: rolesWith('run:write'),
      requestId: context.requestId,
      trace: context.trace,
      idempotencyKey: key,
      requestHash,
      versionId: found.version.id,
      input: checkInput(found.version, input),
    });
  }

  /**
   * Repeats a run that has ended, as a new run with the same version and input. FROM_FAILED keeps
   * what succeeded and runs only the rest. FULL repeats everything, including every effect.
   */
  async rerun(context: RequestContext, request: Rerun): Promise<StartedRun> {
    const { runId, mode, idempotencyKey: key } = request;
    const acknowledged = [...request.acknowledged].sort();
    const requestHash = hashJson({ runId, mode, acknowledged });
    // Naming a task is a statement by a person who may resolve unclear outcomes (ADR 0005).
    const permission: Permission = acknowledged.length > 0 ? 'effect:acknowledge' : 'run:write';
    const operation: Operation = {
      permission,
      action: 'run.rerun',
      resourceType: 'run',
      resourceId: runId,
    };
    // An ended run never changes, so what is checked here still holds when the new run starts.
    const known = await authorized(this.#stores, context, operation, async (store) => {
      const run = await knownRun(store, context, 'run.rerun', key, requestHash);
      if (run !== undefined) return run;
      const source = await store.findRun(runId);
      if (source === undefined) throw notFound('The run');
      if (source.finishedAt === null) {
        throw new ApplicationError('INVALID_TRANSITION', 'Only a run that has ended can run again');
      }
      if (mode === 'FROM_FAILED' && source.status === 'SUCCEEDED') {
        const message = 'Every task of this run succeeded, so none is left to run';
        throw new ApplicationError('INVALID_TRANSITION', message);
      }
      requireAcknowledged(await store.listUncertainTasks(runId), acknowledged);
      return undefined;
    });
    if (known !== undefined) return known;
    return this.#stores.rerun({
      tenantId: context.tenantId,
      actor: context.identity,
      allowedRoles: rolesWith(permission),
      requestId: context.requestId,
      trace: context.trace,
      idempotencyKey: key,
      requestHash,
      sourceRunId: runId,
      mode,
      acknowledged,
    });
  }

  /**
   * Starts no further tasks and asks running ones to stop. The run ends when they have ended.
   * Effects that already happened outside are not undone.
   */
  async cancel(context: RequestContext, runId: string, reason?: string): Promise<ControlledRun> {
    if (reason === timeoutReason) {
      const message = 'is reserved for runs that pass their deadline';
      throw new ApplicationError('INVALID_INPUT', 'The reason is not valid', [
        { code: 'INVALID_VALUE', path: 'reason', message },
      ]);
    }
    return this.#control(context, runId, 'cancel', reason);
  }

  /** Starts no further tasks. Running ones may finish, and can finish the run. */
  pause(context: RequestContext, runId: string): Promise<ControlledRun> {
    return this.#control(context, runId, 'pause');
  }

  resume(context: RequestContext, runId: string): Promise<ControlledRun> {
    return this.#control(context, runId, 'resume');
  }

  async #control(
    context: RequestContext,
    runId: string,
    control: RunControl,
    reason?: string,
  ): Promise<ControlledRun> {
    const operation: Operation = {
      permission: 'run:write',
      action: `run.${control}`,
      resourceType: 'run',
      resourceId: runId,
    };
    await authorized(this.#stores, context, operation, async (store) => {
      if (!(await store.hasRun(runId))) throw notFound('The run');
    });
    return this.#stores.controlRun({
      tenantId: context.tenantId,
      actor: context.identity,
      allowedRoles: rolesWith('run:write'),
      requestId: context.requestId,
      runId,
      control,
      reason,
    });
  }

  get(context: RequestContext, id: string): Promise<Run> {
    return authorized(this.#stores, context, read('run.read', 'run', id), async (store) => {
      const run = await store.findRun(id);
      if (run === undefined) throw notFound('The run');
      return run;
    });
  }

  list(
    context: RequestContext,
    page: PageRequest,
    filter: RunFilter = {},
  ): Promise<Page<RunSummary>> {
    return authorized(this.#stores, context, read('run.list', 'run'), async (store) =>
      toPage(await store.listRuns(page, filter), page, ({ createdAt, id }) => ({
        at: createdAt,
        id,
      })),
    );
  }

  tasks(context: RequestContext, runId: string): Promise<readonly TaskSummary[]> {
    return authorized(this.#stores, context, read('run.tasks', 'run', runId), async (store) => {
      const tasks = await store.listTasks(runId);
      if (tasks.length === 0) throw notFound('The run'); // Every run has a task.
      return tasks;
    });
  }

  /** Tasks of all runs that failed for good, the latest first. */
  failedTasks(context: RequestContext, page: PageRequest): Promise<Page<FailedTask>> {
    return authorized(this.#stores, context, read('task.failed', 'task'), async (store) =>
      toPage(await store.listFailedTasks(page), page, ({ failedAt, id }) => ({ at: failedAt, id })),
    );
  }

  task(context: RequestContext, id: string): Promise<Task> {
    return authorized(this.#stores, context, read('task.read', 'task', id), async (store) => {
      const task = await store.findTask(id);
      if (task === undefined) throw notFound('The task');
      return task;
    });
  }

  attempts(context: RequestContext, taskId: string): Promise<readonly TaskAttempt[]> {
    const operation = read('task.attempts', 'task', taskId);
    return authorized(this.#stores, context, operation, async (store) => {
      if (!(await store.hasTask(taskId))) throw notFound('The task');
      return store.listAttempts(taskId);
    });
  }

  /** Succeeds only if the caller may read this run. */
  assertReadable(context: RequestContext, runId: string): Promise<void> {
    return authorized(this.#stores, context, read('run.events', 'run', runId), async (store) => {
      if (!(await store.hasRun(runId))) throw notFound('The run');
    });
  }

  /** The caller continues with `nextAfter`, also when nothing new has happened yet. */
  events(
    context: RequestContext,
    runId: string,
    { after = '0', limit = 100 }: { readonly after?: string; readonly limit?: number },
  ): Promise<EventPage> {
    return authorized(this.#stores, context, read('run.events', 'run', runId), async (store) => {
      const rows = await store.listEvents(runId, after, limit + 1);
      if (rows.length === 0 && !(await store.hasRun(runId))) throw notFound('The run');
      const items = rows.slice(0, limit);
      return { items, nextAfter: items.at(-1)?.seq ?? after, hasMore: rows.length > limit };
    });
  }
}

function read(action: string, resourceType: string, resourceId?: string): Operation {
  return {
    permission: 'run:read',
    action,
    resourceType,
    ...(resourceId === undefined ? {} : { resourceId }),
  };
}

export function checkInput(version: WorkflowVersion, input: unknown) {
  const { inputSchema } = version.definition;
  // Checked when it was published. Checked again because the database is not trusted blindly.
  if (inputSchema === undefined || !checkSchema(inputSchema, 'inputSchema', new ProblemList())) {
    throw new Error(`Workflow version ${version.id} has no usable input schema`);
  }
  const result = checkRunInput(inputSchema, input);
  if (!result.ok) throw refuseInput(result.problems);
  return result.value;
}
