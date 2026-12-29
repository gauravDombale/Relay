import { sameJson, type JsonObject } from './json.ts';

export type Misfire = 'FIRE_ONCE' | 'SKIP';
export type Overlap = 'SKIP' | 'ALLOW';

/** What a person decides about a schedule. */
export interface ScheduleValues {
  readonly name: string;
  readonly workflowId: string;
  readonly version: number;
  readonly cron: string;
  readonly timeZone: string;
  readonly misfire: Misfire;
  readonly overlap: Overlap;
  readonly input: JsonObject;
}

export const misfireWords: Readonly<Record<Misfire, string>> = {
  FIRE_ONCE: 'Start one run, for the latest of them',
  SKIP: 'Start no run for them',
};
export const overlapWords: Readonly<Record<Overlap, string>> = {
  SKIP: 'Start no run for this time',
  ALLOW: 'Start another run beside it',
};

const spaces = (text: string): string => text.trim().replace(/\s+/g, ' ');

/** Whether the stored values are the ones that were sent. The API tidies spaces and zone names. */
export const sameValues = (stored: ScheduleValues, sent: ScheduleValues): boolean =>
  stored.name === sent.name &&
  stored.workflowId === sent.workflowId &&
  stored.version === sent.version &&
  stored.cron === spaces(sent.cron) &&
  stored.timeZone.toLowerCase() === sent.timeZone.toLowerCase() &&
  stored.misfire === sent.misfire &&
  stored.overlap === sent.overlap &&
  sameJson(stored.input, sent.input);

interface Firing {
  readonly status: string;
  readonly reason: string | null;
}
const skipped: Readonly<Record<string, string>> = {
  MISSED: 'no scheduler was running',
  OVERLAP: 'the previous run had not ended',
  BACKLOG_FULL: 'too many earlier times were still waiting',
  DISABLED: 'the schedule was disabled',
};

/** What happened at one time of a schedule. */
export function describeFiring({ status, reason }: Firing): string {
  if (status === 'STARTED') return 'Started a run';
  if (status === 'PENDING') return 'Waits, because a limit refuses its run for now';
  if (status !== 'SKIPPED') return status;
  if (reason === null) return 'Skipped';
  return `Skipped: ${Object.hasOwn(skipped, reason) ? (skipped[reason] ?? reason) : reason}`;
}
