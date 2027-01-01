import type { EffectClass, RetryPolicy } from '@relay/domain';
import type { Completion } from './work-queue.ts';

/** An attempt whose worker stopped extending its lease. */
export interface ExpiredLease {
  readonly tenantId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly fence: string;
  readonly effectClass: EffectClass;
  readonly retry: RetryPolicy;
  /** The attempt used all its time. Otherwise its worker disappeared. */
  readonly timedOut: boolean;
  /** The `traceparent` of what started the run. Null for runs of an earlier version. */
  readonly trace: string | null;
  /** Milliseconds since 1970, by the database's clock. */
  readonly startedAt: number;
}

export type Recovery = Exclude<Completion, { readonly next: 'SUCCEEDED' }>;

export interface OverdueRun {
  readonly tenantId: string;
  readonly runId: string;
}

export const inconsistencies = [
  'RUN_COUNTERS',
  'RUN_CANNOT_PROGRESS',
  'TASKS_HELD_BACK',
  'PENDING_PARENTS',
  'TENANT_COUNTERS',
] as const;

export interface Inconsistency {
  readonly problem: (typeof inconsistencies)[number];
  readonly runId: string | null;
}

/** The whole system in numbers. Times are how long ago something should have happened, or 0. */
export interface QueueStatus {
  readonly ready: number;
  readonly active: number;
  /** Of the tasks that a worker could take now. Those that wait for a limit do not count. */
  readonly oldestMs: number;
  readonly lateMs: Readonly<Record<'runs' | 'leases' | 'retries' | 'schedules', number>>;
}

/** Ages of the newest good backup, of the last check of all backups, and of the archived log. */
export interface BackupStatus {
  /** Infinite if there has never been one. */
  readonly ageMs: Readonly<Record<'backup' | 'check' | 'archive', number>>;
  /** The last check found a backup or a part of the log that cannot be restored. */
  readonly damaged: boolean;
}

/** What a scheduler may do. Each method is one short transaction, for at most one tenant. */
export interface RecoveryQueue {
  expiredLeases(limit: number): Promise<readonly ExpiredLease[]>;
  /** False means that the attempt was no longer expired, and that nothing was changed. */
  settleExpired(lease: ExpiredLease, recovery: Recovery): Promise<boolean>;
  /** Open runs that have passed their deadline. */
  overdueRuns(limit: number): Promise<readonly OverdueRun[]>;
  /** Cancels the run. False means that it had already ended or was being cancelled. */
  expireRun(run: OverdueRun): Promise<boolean>;
  tenantsWithDueRetries(limit: number): Promise<readonly string[]>;
  /** Returns how many tasks became ready. */
  promoteRetries(tenantId: string, limit: number): Promise<number>;
  /** Pages through all tenants. Starts at the beginning without `after`. */
  tenants(limit: number, after?: string): Promise<readonly string[]>;
  findInconsistencies(tenantId: string): Promise<readonly Inconsistency[]>;
  status(): Promise<QueueStatus>;
  /** Undefined if this system has no backups, as in development. */
  backups(): Promise<BackupStatus | undefined>;
}
