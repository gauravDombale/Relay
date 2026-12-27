import {
  checkRunInput,
  checkSchema,
  findJsonProblem,
  limits,
  ProblemList,
  type Problem,
} from '@relay/domain';
import { ApplicationError, notFound } from './errors.ts';
import { authorized, type Operation, type RequestContext } from './guard.ts';
import { rolesWith } from './identity.ts';
import type { Run, StartedRun, TenantStores, WorkflowVersion } from './ports.ts';
import { hashJson } from './workflow-service.ts';

export interface StartRun {
  readonly workflowId: string;
  /** Undefined means the latest version at the time of the first request. */
  readonly version?: number | undefined;
  readonly input: unknown;
  readonly idempotencyKey: string;
}

const refuseInput = (problems: readonly Problem[]): ApplicationError =>
  new ApplicationError('INVALID_INPUT', 'The run input is not valid', problems);

function checkSize(input: unknown): void {
  const problem = findJsonProblem(input);
  if (problem !== undefined) {
    throw refuseInput([{ code: 'INVALID_VALUE', path: 'input', message: problem }]);
  }
  if (Buffer.byteLength(JSON.stringify(input)) > limits.taskPayloadBytes) {
    const message = `At most ${limits.taskPayloadBytes} bytes are allowed`;
    throw refuseInput([{ code: 'LIMIT_EXCEEDED', path: 'input', message }]);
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
      const known = await store.findIdempotentRun(context.identity.id, key);
      if (known !== undefined) {
        if (known.requestHash.equals(requestHash)) return { run: known.run };
        throw new ApplicationError(
          'IDEMPOTENCY_MISMATCH',
          'This Idempotency-Key was already used for a different request',
        );
      }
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
      idempotencyKey: key,
      requestHash,
      versionId: found.version.id,
      input: checkInput(found.version, input),
    });
  }

  get(context: RequestContext, id: string): Promise<Run> {
    const operation: Operation = {
      permission: 'run:read',
      action: 'run.read',
      resourceType: 'run',
      resourceId: id,
    };
    return authorized(this.#stores, context, operation, async (store) => {
      const run = await store.findRun(id);
      if (run === undefined) throw notFound('The run');
      return run;
    });
  }
}

function checkInput(version: WorkflowVersion, input: unknown) {
  const { inputSchema } = version.definition;
  // Checked when it was published. Checked again because the database is not trusted blindly.
  if (inputSchema === undefined || !checkSchema(inputSchema, 'inputSchema', new ProblemList())) {
    throw new Error(`Workflow version ${version.id} has no usable input schema`);
  }
  const result = checkRunInput(inputSchema, input);
  if (!result.ok) throw refuseInput(result.problems);
  return result.value;
}
