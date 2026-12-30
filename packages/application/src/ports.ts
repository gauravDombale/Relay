import type {
  CompiledWorkflow,
  JsonObject,
  MisfirePolicy,
  OverlapPolicy,
  RerunMode,
  RunControl,
} from '@relay/domain';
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

export type VersionSummary = Pick<WorkflowVersion, 'version' | 'contentHash' | 'publishedAt'>;

export interface AuditRecord {
  readonly id: string;
  readonly at: string;
  readonly actorKind: string;
  readonly actorId: string | null;
  /** Null for a person who is not a member any more, and for Relay itself. */
  readonly actorName: string | null;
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
  /** Newest first, starting below `before`. Empty if the workflow does not exist. */
  listVersions(
    workflowId: string,
    before: number | undefined,
    limit: number,
  ): Promise<readonly VersionSummary[]>;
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
  readonly workflowName: string;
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
  /** The earlier run that this one repeats. It may have been removed since. */
  readonly rerunOf: string | null;
  readonly rerunMode: RerunMode | null;
}

/** A run without its input, which can be large. */
export type RunSummary = Omit<Run, 'input'>;

export interface StoredError {
  readonly code: string;
  readonly message: string;
}

/** A task without its output, which can be large. */
export interface TaskSummary {
  readonly id: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly state: string;
  readonly handlerType: string;
  readonly handlerVersion: number;
  readonly effectClass: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  /** Set only while the task waits for its next attempt. */
  readonly retryAt: string | null;
  readonly error: StoredError | null;
  readonly finishedAt: string | null;
  /** The output was taken from the earlier run, so this run has no attempt. */
  readonly imported: boolean;
  /** Ready, but it may not start yet: the run is paused, or as many tasks run as it allows. */
  readonly held: boolean;
}

export interface Task extends TaskSummary {
  readonly output: JsonObject | null;
}

/** A task that failed for good, with what a person needs to find and judge it. */
export interface FailedTask {
  readonly id: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly version: number;
  readonly nodeId: string;
  readonly handlerType: string;
  readonly effectClass: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly error: StoredError;
  readonly failedAt: string;
}

export interface TaskAttempt {
  readonly attempt: number;
  readonly workerId: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  /** Null while the attempt is running. */
  readonly outcome: string | null;
  readonly error: StoredError | null;
}

export interface RunEvent {
  /** Counts from 1 without gaps in each run. A string, because it is a 64-bit number. */
  readonly seq: string;
  readonly type: string;
  readonly payloadVersion: number;
  readonly payload: JsonObject;
  readonly at: string;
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
  /** Stored with the run, so that its attempts can continue the trace. */
  readonly trace?: string | undefined;
}

export interface RerunCommand extends Omit<StartRunCommand, 'versionId' | 'input'> {
  readonly sourceRunId: string;
  readonly mode: RerunMode;
  /** Tasks whose effect may have happened, and which somebody has checked. */
  readonly acknowledged: readonly string[];
}

/** Requests that create a run. Each has its own idempotency keys. */
export type CreateOperation = 'run.start' | 'run.rerun';

export interface ControlRunCommand {
  readonly tenantId: string;
  readonly actor: Identity;
  /** Roles that may control runs. The database checks them again inside the transaction. */
  readonly allowedRoles: readonly Role[];
  readonly requestId: string;
  readonly runId: string;
  readonly control: RunControl;
  readonly reason: string | undefined;
}

export interface ControlledRun {
  readonly id: string;
  readonly status: string;
}

/** Undefined fields do not matter. */
export interface RunFilter {
  /** A status, or OPEN for every run that has not ended. */
  readonly status?: string | undefined;
  readonly workflowId?: string | undefined;
  /** The first moment that is included. */
  readonly createdFrom?: string | undefined;
  /** The first moment that is not included any more. */
  readonly createdBefore?: string | undefined;
}

export interface RunStore {
  listRuns(page: PageRequest, filter: RunFilter): Promise<readonly RunSummary[]>;
  hasRun(id: string): Promise<boolean>;
  /** All tasks of a run, in the order of its definition. A run has at most 100. */
  listTasks(runId: string): Promise<readonly TaskSummary[]>;
  /** Failed tasks of all runs, the latest first. */
  listFailedTasks(page: PageRequest): Promise<readonly FailedTask[]>;
  hasTask(id: string): Promise<boolean>;
  findTask(id: string): Promise<Task | undefined>;
  listAttempts(taskId: string): Promise<readonly TaskAttempt[]>;
  /** How far a run has come, or undefined if there is no such run. */
  findProgress(
    id: string,
  ): Promise<{ readonly lastSeq: string; readonly finished: boolean } | undefined>;
  /** Events after the given one, oldest first. */
  listEvents(runId: string, after: string, limit: number): Promise<readonly RunEvent[]>;
  findRun(id: string): Promise<Run | undefined>;
  /** Node IDs of tasks in an ended run whose effect may have happened without Relay knowing. */
  listUncertainTasks(runId: string): Promise<readonly string[]>;
  findIdempotentRun(
    operation: CreateOperation,
    actorId: string,
    key: string,
  ): Promise<{ readonly requestHash: Buffer; readonly run: StartedRun } | undefined>;
}

export interface Usage {
  readonly limit: number;
  readonly used: number;
}

export interface TenantLimits {
  readonly activeTasks: Usage;
  readonly openRuns: Usage;
  /** Ready tasks, also those that wait for the limit of their run. */
  readonly readyTasks: Usage;
  /** Definitions, inputs and outputs, and an estimate for the history of each task. */
  readonly storedBytes: Usage;
  /** Only the types that have a limit. */
  readonly taskTypes: readonly (Usage & { readonly type: string })[];
}

export interface WorkerInstance {
  readonly id: string;
  /** RUNNING, STOPPING, STOPPED, or SILENT if it has not reported for a while. */
  readonly state: string;
  readonly slots: number;
  /** Tasks of this tenant that it runs now. It may run others too. */
  readonly running: number;
  readonly startedAt: string;
  readonly lastSeenAt: string;
  readonly taskTypes: readonly { readonly type: string; readonly version: number }[];
}

/** A task type that this tenant uses now. */
export interface WorkingType {
  readonly type: string;
  readonly version: number;
  /** Ready tasks that a worker may take now. */
  readonly waiting: number;
  readonly running: number;
  readonly waitingSince: string | null;
  /** Running workers that support it. */
  readonly workers: number;
}

export interface WorkerStatus {
  readonly workers: readonly WorkerInstance[];
  readonly taskTypes: readonly WorkingType[];
}

export interface WorkerStatusStore {
  /** A worker counts as silent when its last report is older than `silentMs`. */
  findWorkerStatus(silentMs: number): Promise<WorkerStatus>;
}

export interface LimitStore {
  findLimits(): Promise<TenantLimits>;
  putTaskTypeLimit(type: string, maxActive: number): Promise<void>;
  removeTaskTypeLimit(type: string): Promise<boolean>;
}

export interface ScheduleValues {
  readonly name: string;
  readonly versionId: string;
  readonly cron: string;
  readonly timeZone: string;
  readonly input: JsonObject;
  readonly misfire: MisfirePolicy;
  readonly overlap: OverlapPolicy;
}

/** A schedule without its input, which can be large. */
export interface ScheduleSummary extends Omit<ScheduleValues, 'versionId' | 'input'> {
  readonly id: string;
  readonly workflowId: string;
  readonly workflowName: string;
  readonly version: number;
  readonly enabled: boolean;
  /** Null while the schedule is disabled. */
  readonly nextFireAt: string | null;
  /** Firings that wait because a limit refuses their run. */
  readonly waiting: number;
  readonly lastRunId: string | null;
  /** Changes with every edit, but not with a firing. */
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface Schedule extends ScheduleSummary {
  readonly input: JsonObject;
}

export interface ScheduleFiring {
  readonly scheduledAt: string;
  readonly status: 'PENDING' | 'STARTED' | 'SKIPPED';
  /** Why no run started. Null unless skipped. */
  readonly reason: 'MISSED' | 'OVERLAP' | 'BACKLOG_FULL' | 'DISABLED' | null;
  readonly runId: string | null;
  /** The first time that was missed before this one. Null if none was. */
  readonly missedSince: string | null;
  readonly createdAt: string;
}

/** Times are milliseconds since 1970. */
export interface ScheduleStore {
  listSchedules(page: PageRequest): Promise<readonly ScheduleSummary[]>;
  findSchedule(id: string): Promise<Schedule | undefined>;
  lockSchedule(id: string): Promise<Schedule | undefined>;
  /** By the database's clock. */
  currentTime(): Promise<number>;
  /** Keeps the answer true until the transaction ends. */
  hasRoomForSchedule(): Promise<boolean>;
  createSchedule(values: ScheduleValues, nextFireAt: number): Promise<string>;
  replaceSchedule(id: string, values: ScheduleValues): Promise<void>;
  setNextFiring(id: string, nextFireAt: number): Promise<void>;
  enableSchedule(id: string, nextFireAt: number): Promise<void>;
  /** Also gives up the firings that wait. */
  disableSchedule(id: string): Promise<void>;
  deleteSchedule(id: string): Promise<boolean>;
  listFirings(id: string, page: PageRequest): Promise<readonly ScheduleFiring[]>;
}

/** Data access inside one transaction, limited to one tenant. */
export interface TenantStore
  extends WorkflowStore, RunStore, LimitStore, ScheduleStore, WorkerStatusStore {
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
  /** As `startRun`, from an earlier run that has ended. */
  rerun(command: RerunCommand): Promise<StartedRun>;
  /** Commits the whole change, or nothing. Repeating it returns the current status. */
  controlRun(command: ControlRunCommand): Promise<ControlledRun>;
}
