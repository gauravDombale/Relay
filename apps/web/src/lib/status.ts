export type Tone = 'good' | 'active' | 'waiting' | 'serious' | 'critical' | 'neutral';

export interface Status {
  readonly label: string;
  readonly tone: Tone;
}

/** Run statuses, task states and attempt outcomes share names, and mean the same in each. */
const statuses: Readonly<Record<string, Status>> = {
  QUEUED: { label: 'Queued', tone: 'waiting' },
  RUNNING: { label: 'Running', tone: 'active' },
  PAUSED: { label: 'Paused', tone: 'waiting' },
  CANCELLING: { label: 'Cancelling', tone: 'waiting' },
  SUCCEEDED: { label: 'Succeeded', tone: 'good' },
  IMPORTED: { label: 'Kept from the earlier run', tone: 'good' },
  FAILED: { label: 'Failed', tone: 'critical' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
  BLOCKED: { label: 'Waiting for other tasks', tone: 'waiting' },
  READY: { label: 'Waiting for a worker', tone: 'waiting' },
  HELD: { label: 'Waiting for a free place in this run', tone: 'waiting' },
  RETRY_WAIT: { label: 'Waiting to retry', tone: 'waiting' },
  SKIPPED: { label: 'Skipped', tone: 'neutral' },
  LEASE_EXPIRED: { label: 'Worker lost', tone: 'serious' },
  TIMEOUT: { label: 'Timed out', tone: 'serious' },
};

export const statusOf = (name: string): Status =>
  statuses[name] ?? { label: name, tone: 'neutral' };

export const isFinished = (runStatus: string): boolean =>
  runStatus === 'SUCCEEDED' || runStatus === 'FAILED' || runStatus === 'CANCELLED';
