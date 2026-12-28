import { latestTime, nextTime, type Cron } from './cron.ts';

/** What to do about times that passed while no scheduler was running. */
export type MisfirePolicy = 'FIRE_ONCE' | 'SKIP';
/** What to do when the previous run of the schedule has not ended. */
export type OverlapPolicy = 'SKIP' | 'ALLOW';

/** A time that is this late, in milliseconds, was missed. Less is normal delay. */
export const misfireGraceMs = 60_000;

export interface FiringPlan {
  /** The one time to start a run for. Undefined if every due time was missed and is skipped. */
  readonly fireAt: number | undefined;
  /** When the schedule is due again. Always after now. */
  readonly nextAt: number;
}

/**
 * Decides what a schedule does that was due at `dueAt`. However many times were missed, at most
 * one run starts, and it is for the latest of them. Undefined if the schedule has no further time.
 */
export function planFiring(
  schedule: { readonly cron: Cron; readonly timeZone: string; readonly misfire: MisfirePolicy },
  dueAt: number,
  now: number,
): FiringPlan | undefined {
  const { cron, timeZone, misfire } = schedule;
  const nextAt = nextTime(cron, timeZone, Math.max(dueAt, now));
  if (nextAt === undefined) return undefined;
  // At least `dueAt`, also if newer time zone rules no longer contain it.
  const latest = Math.max(dueAt, latestTime(cron, timeZone, now) ?? dueAt);
  const missed = now - latest > misfireGraceMs;
  return { fireAt: missed && misfire === 'SKIP' ? undefined : latest, nextAt };
}
