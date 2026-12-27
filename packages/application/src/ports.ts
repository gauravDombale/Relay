import type { CompiledWorkflow, JsonObject } from '@relay/domain';
import type { Identity, Role, TokenScope } from './identity.ts';
import type { PageRequest } from './pagination.ts';

export interface Session {
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

export interface VerifiedLogin {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

export interface TenantSummary {
  readonly id: string;
  readonly name: string;
  readonly role: string;
}

/** Lookups that happen before a tenant is known. */
export interface IdentityStore {
  login(login: VerifiedLogin, sessionHash: Buffer, sessionSeconds: number): Promise<void>;
  findSession(sessionHash: Buffer): Promise<Session | undefined>;
  revokeSession(sessionHash: Buffer): Promise<void>;
  findToken(
    tokenHash: Buffer,
  ): Promise<{ id: string; tenantId: string; scopes: readonly TokenScope[] } | undefined>;
  tenantsOf(userId: string): Promise<readonly TenantSummary[]>;
  createTenant(userId: string, name: string, requestId: string): Promise<string>;
}

export interface AuditEntry {
  readonly actor: Identity;
  readonly requestId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly outcome: 'ALLOWED' | 'DENIED';
  readonly details?: JsonObject;
}

export interface Member {
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly role: string;
  readonly createdAt: string;
}

export interface ApiToken {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface Workflow {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly latestVersion: number | null;
}

export interface Draft {
  readonly revision: number;
  readonly definition: JsonObject;
  readonly updatedAt: string;
}

export interface WorkflowVersion {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly publishedAt: string;
  readonly definition: JsonObject;
}

export interface AuditRecord {
  readonly id: string;
  readonly at: string;
  readonly actorKind: string;
  readonly actorId: string | null;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly outcome: string;
  readonly requestId: string | null;
  readonly details: JsonObject;
}

/** Lists return up to one row more than the limit. */
export interface WorkflowStore {
  listWorkflows(page: PageRequest): Promise<readonly Workflow[]>;
  findWorkflow(id: string): Promise<Workflow | undefined>;
  createWorkflow(name: string, definition: JsonObject): Promise<Workflow>;
  findDraft(workflowId: string): Promise<Draft | undefined>;
  lockDraft(workflowId: string): Promise<Draft | undefined>;
  /** Returns undefined if the revision is no longer current or the workflow does not exist. */
  saveDraft(
    workflowId: string,
    revision: number,
    definition: JsonObject,
  ): Promise<Draft | undefined>;
  latestVersion(workflowId: string): Promise<WorkflowVersion | undefined>;
  findVersion(workflowId: string, version: number): Promise<WorkflowVersion | undefined>;
  addVersion(
    workflowId: string,
    version: number,
    definition: CompiledWorkflow,
    hash: Buffer,
  ): Promise<WorkflowVersion>;
  listAudit(page: PageRequest): Promise<readonly AuditRecord[]>;
}

export interface StartedRun {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly status: string;
  readonly createdAt: string;
  /** True when an earlier request with the same key created the run. */
  readonly replayed: boolean;
}

export interface Run {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly status: string;
  readonly input: JsonObject;
  readonly total: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly unfinished: number;
  readonly cancelReason: string | null;
  readonly createdAt: string;
  readonly deadlineAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface StartRunCommand {
  readonly tenantId: string;
  readonly actor: Identity;
  /** Roles that may start runs. The database checks them again inside the transaction. */
  readonly allowedRoles: readonly Role[];
  readonly requestId: string;
  readonly idempotencyKey: string;
  readonly requestHash: Buffer;
  readonly versionId: string;
  readonly input: JsonObject;
}

export interface RunStore {
  findRun(id: string): Promise<Run | undefined>;
  findIdempotentRun(
    actorId: string,
    key: string,
  ): Promise<{ readonly requestHash: Buffer; readonly run: StartedRun } | undefined>;
}

/** Data access inside one transaction, limited to one tenant. */
export interface TenantStore extends WorkflowStore, RunStore {
  roleOf(userId: string): Promise<Role | undefined>;
  audit(entry: AuditEntry): Promise<void>;

  listMembers(): Promise<readonly Member[]>;
  /** Locks the owners' rows, so two requests cannot both remove "the other" owner. */
  lockOwners(): Promise<readonly string[]>;
  putMember(userId: string, role: Role): Promise<void>;
  removeMember(userId: string): Promise<boolean>;

  listTokens(): Promise<readonly ApiToken[]>;
  createToken(token: {
    name: string;
    hash: Buffer;
    scopes: readonly TokenScope[];
    createdBy: string;
    lifetimeDays: number;
  }): Promise<ApiToken>;
  revokeToken(id: string): Promise<boolean>;
}

export interface TenantStores {
  inTenant<T>(tenantId: string, work: (store: TenantStore) => Promise<T>): Promise<T>;
  /** Commits the run and its whole graph, or nothing. */
  startRun(command: StartRunCommand): Promise<StartedRun>;
}
