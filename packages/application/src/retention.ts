export interface RetentionLimits {
  /** For finished runs and for the history of schedules. */
  readonly runDays: number;
  readonly auditDays: number;
}

export interface OldRun {
  readonly tenantId: string;
  readonly runId: string;
  readonly tasks: number;
}

export interface PurgedRuns {
  readonly runs: number;
  readonly tasks: number;
  readonly bytes: number;
}

export type PurgedRows = Readonly<
  Record<'idempotencyKeys' | 'sessions' | 'firings' | 'auditEvents', number>
>;

/** Removes what is old. Each method is one short transaction, and the database checks each age. */
export interface Retention {
  /** Finished runs that are old enough, the oldest first. */
  oldRuns(limits: RetentionLimits, limit: number): Promise<readonly OldRun[]>;
  /** Removes these runs of one tenant, except those that are open, too young or in use. */
  purgeRuns(
    tenantId: string,
    runIds: readonly string[],
    limits: RetentionLimits,
  ): Promise<PurgedRuns>;
  /** Removes at most `limit` rows of each kind. */
  purgeExpired(limits: RetentionLimits, limit: number): Promise<PurgedRows>;
}
