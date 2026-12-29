import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import {
  compileWorkflow,
  findJsonProblem,
  isJson,
  isJsonObject,
  limits,
  type CompiledWorkflow,
  type HandlerCatalog,
  type JsonObject,
  type ProblemCode,
} from '@relay/domain';
import { ApplicationError, notFound } from './errors.ts';
import { auditEntry, authorized, type Operation, type RequestContext } from './guard.ts';
import { taskTypes } from './handler-catalog.ts';
import type { Permission } from './identity.ts';
import { toPage, type Page, type PageRequest } from './pagination.ts';
import type {
  AuditRecord,
  Draft,
  TenantStore,
  TenantStores,
  VersionSummary,
  Workflow,
  WorkflowVersion,
} from './ports.ts';

const emptyDefinition: JsonObject = { schemaVersion: 1, nodes: [] };

/** SHA-256 of the RFC 8785 form, so key order and spacing do not change the hash. */
export function hashJson(value: unknown): Buffer {
  const text = canonicalize(value);
  if (text === undefined) throw new Error('The value has no JSON form');
  return createHash('sha256').update(text).digest();
}

function requireObject(definition: unknown): JsonObject {
  const refuse = (code: ProblemCode, message: string): ApplicationError =>
    new ApplicationError('INVALID_DEFINITION', 'The definition cannot be stored', [
      { code, path: '', message },
    ]);
  if (!isJson(definition) || !isJsonObject(definition)) {
    throw refuse('INVALID_DEFINITION', findJsonProblem(definition) ?? 'must be an object');
  }
  if (Buffer.byteLength(JSON.stringify(definition)) > limits.definitionBytes) {
    throw refuse('LIMIT_EXCEEDED', `At most ${limits.definitionBytes} bytes are allowed`);
  }
  return definition;
}

function operation(permission: Permission, action: string, resourceId?: string): Operation {
  return {
    permission,
    action,
    resourceType: 'workflow',
    ...(resourceId === undefined ? {} : { resourceId }),
  };
}

export class WorkflowService {
  readonly #stores: TenantStores;
  readonly #handlers: HandlerCatalog;

  constructor(stores: TenantStores, handlers: HandlerCatalog) {
    this.#stores = stores;
    this.#handlers = handlers;
  }

  list(context: RequestContext, page: PageRequest): Promise<Page<Workflow>> {
    const work = async (store: TenantStore) =>
      toPage(await store.listWorkflows(page), page, ({ createdAt, id }) => ({ at: createdAt, id }));
    return authorized(this.#stores, context, operation('workflow:read', 'workflow.list'), work);
  }

  get(context: RequestContext, id: string): Promise<Workflow> {
    const read = operation('workflow:read', 'workflow.read', id);
    return authorized(this.#stores, context, read, async (store) => {
      const workflow = await store.findWorkflow(id);
      if (workflow === undefined) throw notFound('The workflow');
      return workflow;
    });
  }

  create(
    context: RequestContext,
    input: { readonly name: string; readonly definition?: unknown },
  ): Promise<Workflow> {
    const write = operation('workflow:write', 'workflow.create');
    return authorized(this.#stores, context, write, async (store) => {
      const definition = requireObject(input.definition ?? emptyDefinition);
      const workflow = await store.createWorkflow(input.name, definition);
      await store.audit({ ...auditEntry(context, write, 'ALLOWED'), resourceId: workflow.id });
      return workflow;
    });
  }

  getDraft(context: RequestContext, id: string): Promise<Draft> {
    const read = operation('workflow:read', 'workflow.draft.read', id);
    return authorized(this.#stores, context, read, (store) => requireDraft(store, id));
  }

  /** Saves only if nobody else has saved since `revision` was read. */
  saveDraft(
    context: RequestContext,
    id: string,
    revision: number,
    definition: unknown,
  ): Promise<Draft> {
    const write = operation('workflow:write', 'workflow.draft.update', id);
    return authorized(this.#stores, context, write, async (store) => {
      const saved = await store.saveDraft(id, revision, requireObject(definition));
      if (saved === undefined) {
        const current = await requireDraft(store, id);
        throw staleRevision(current.revision);
      }
      await store.audit({
        ...auditEntry(context, write, 'ALLOWED'),
        details: { revision: saved.revision },
      });
      return saved;
    });
  }

  validate(
    context: RequestContext,
    id: string,
  ): Promise<{ readonly revision: number; readonly contentHash: string }> {
    const write = operation('workflow:write', 'workflow.validate', id);
    return authorized(this.#stores, context, write, async (store) => {
      const draft = await requireDraft(store, id);
      const contentHash = hashJson(this.#compile(draft)).toString('hex');
      return { revision: draft.revision, contentHash };
    });
  }

  /** Publishes exactly the revision that the caller has seen. Unchanged content is not repeated. */
  publish(
    context: RequestContext,
    id: string,
    revision: number,
  ): Promise<{ readonly version: WorkflowVersion; readonly created: boolean }> {
    const write = operation('workflow:write', 'workflow.publish', id);
    return authorized(this.#stores, context, write, async (store) => {
      // The lock orders publishes of one workflow, so version numbers have no gaps or races.
      const draft = await store.lockDraft(id);
      if (draft === undefined) throw notFound('The workflow');
      if (draft.revision !== revision) throw staleRevision(draft.revision);
      const definition = this.#compile(draft);
      const hash = hashJson(definition);
      const latest = await store.latestVersion(id);
      if (latest?.contentHash === hash.toString('hex')) return { version: latest, created: false };
      const version = await store.addVersion(id, (latest?.version ?? 0) + 1, definition, hash);
      await store.audit({
        ...auditEntry(context, write, 'ALLOWED'),
        details: { version: version.version, contentHash: version.contentHash },
      });
      return { version, created: true };
    });
  }

  getVersion(context: RequestContext, id: string, version: number): Promise<WorkflowVersion> {
    const read = operation('workflow:read', 'workflow.version.read', id);
    return authorized(this.#stores, context, read, async (store) => {
      const found = await store.findVersion(id, version);
      if (found === undefined) throw notFound('The workflow version');
      return found;
    });
  }

  /** The cursor is the last version seen. Versions count up, so they order the list by themselves. */
  listVersions(
    context: RequestContext,
    id: string,
    { limit, cursor }: { readonly limit: number; readonly cursor?: string | undefined },
  ): Promise<Page<VersionSummary>> {
    if (cursor !== undefined && !/^[1-9][0-9]{0,8}$/.test(cursor)) {
      throw new ApplicationError('INVALID_INPUT', 'The cursor is not valid');
    }
    const before = cursor === undefined ? undefined : Number(cursor);
    const read = operation('workflow:read', 'workflow.version.list', id);
    return authorized(this.#stores, context, read, async (store) => {
      if ((await store.findWorkflow(id)) === undefined) throw notFound('The workflow');
      const rows = await store.listVersions(id, before, limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      const nextCursor = rows.length > limit && last !== undefined ? String(last.version) : null;
      return { items, nextCursor };
    });
  }

  /** The same for every tenant, but only its members may ask. */
  listTaskTypes(context: RequestContext): Promise<typeof taskTypes> {
    const read: Operation = {
      permission: 'workflow:read',
      action: 'task_type.list',
      resourceType: 'task_type',
    };
    return authorized(this.#stores, context, read, () => Promise.resolve(taskTypes));
  }

  listAudit(context: RequestContext, page: PageRequest): Promise<Page<AuditRecord>> {
    const read: Operation = {
      permission: 'audit:read',
      action: 'audit.list',
      resourceType: 'audit_event',
    };
    return authorized(this.#stores, context, read, async (store) =>
      toPage(await store.listAudit(page), page, ({ at, id }) => ({ at, id })),
    );
  }

  #compile(draft: Draft): CompiledWorkflow {
    const result = compileWorkflow(draft.definition, this.#handlers);
    if (result.ok) return result.value;
    throw new ApplicationError(
      'INVALID_DEFINITION',
      'The workflow definition has problems',
      result.problems,
    );
  }
}

async function requireDraft(store: TenantStore, id: string): Promise<Draft> {
  const draft = await store.findDraft(id);
  if (draft === undefined) throw notFound('The workflow');
  return draft;
}

const staleRevision = (current: number): ApplicationError =>
  new ApplicationError(
    'REVISION_MISMATCH',
    `The draft has changed. The current revision is ${current}`,
  );
