import type { FiringPlan, MisfirePolicy } from '@relay/domain';

export interface DueSchedule {
  readonly tenantId: string;
  readonly id: string;
  readonly revision: number;
  readonly cron: string;
  readonly timeZone: string;
  readonly misfire: MisfirePolicy;
  /** Milliseconds since 1970. Both come from the database, whose clock decides what is late. */
  readonly dueAt: number;
  readonly now: number;
}

/**
 * PENDING means that a limit refused the run for now. MISSED, OVERLAP and BACKLOG_FULL mean that
 * no run starts for this time.
 */
export const firingResults = ['STARTED', 'PENDING', 'MISSED', 'OVERLAP', 'BACKLOG_FULL'] as const;
export type FiringResult = (typeof firingResults)[number];

/** How a scheduler fires schedules. Each method is one short transaction. */
export interface ScheduleQueue {
  dueSchedules(limit: number): Promise<readonly DueSchedule[]>;
  /**
   * Undefined means that another scheduler or an edit was first, and that nothing was changed.
   * A run that starts keeps `trace`, a W3C `traceparent`.
   */
  fire(due: DueSchedule, plan: FiringPlan, trace?: string): Promise<FiringResult | undefined>;
  schedulesWithBacklog(
    limit: number,
  ): Promise<readonly { readonly tenantId: string; readonly id: string }[]>;
  /** Tries the oldest firing that waits. Undefined means that there was nothing to do. */
  retryFiring(tenantId: string, id: string, trace?: string): Promise<FiringResult | undefined>;
}
