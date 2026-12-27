import type { EffectClass, RetryPolicy } from './definition.ts';

export type FailureCode =
  | 'TRANSIENT'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'LEASE_EXPIRED'
  | 'PERMANENT'
  | 'AUTH'
  | 'VALIDATION'
  | 'INPUT_TOO_LARGE'
  | 'OUTPUT_TOO_LARGE'
  | 'INPUT_REF_MISSING';

export interface Failure {
  readonly code: FailureCode;
  /** True only when the handler knows that the external effect did not happen. */
  readonly effectNotPerformed?: boolean;
  readonly retryAfterMs?: number;
}

export type RetryDecision =
  | { readonly kind: 'retry'; readonly delayMs: number }
  | { readonly kind: 'fail'; readonly code: FailureCode | 'REVIEW_REQUIRED' };

const MAX_RETRY_AFTER_MS = 900_000;
/** Keeps recovery from a lost worker within its 10 s target (docs/low-level-design.md). */
const MAX_LOST_LEASE_DELAY_MS = 3_000;

const retryable: Readonly<Record<FailureCode, boolean>> = {
  TRANSIENT: true,
  RATE_LIMITED: true,
  TIMEOUT: true,
  LEASE_EXPIRED: true,
  PERMANENT: false,
  AUTH: false,
  VALIDATION: false,
  INPUT_TOO_LARGE: false,
  OUTPUT_TOO_LARGE: false,
  INPUT_REF_MISSING: false,
};

/** Capped exponential backoff with full jitter. `random` must return a value in [0, 1). */
export function retryDelayMs(
  policy: RetryPolicy,
  attempt: number,
  failure: Failure,
  random: () => number,
): number {
  const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  const jittered = Math.floor(random() * (ceiling + 1));
  if (failure.code === 'LEASE_EXPIRED') return Math.min(jittered, MAX_LOST_LEASE_DELAY_MS);
  const requested = Math.min(Math.max(0, failure.retryAfterMs ?? 0), MAX_RETRY_AFTER_MS);
  return Math.max(jittered, Math.ceil(requested));
}

/** Decides what happens after attempt number `attempt` (counted from 1) fails. */
export function decideRetry(
  policy: RetryPolicy,
  effectClass: EffectClass,
  attempt: number,
  failure: Failure,
  random: () => number,
): RetryDecision {
  if (!retryable[failure.code]) return { kind: 'fail', code: failure.code };
  // The effect may already have happened, so repeating it could duplicate it.
  if (effectClass === 'NON_IDEMPOTENT' && failure.effectNotPerformed !== true) {
    return { kind: 'fail', code: 'REVIEW_REQUIRED' };
  }
  if (attempt >= policy.maxAttempts) return { kind: 'fail', code: failure.code };
  return { kind: 'retry', delayMs: retryDelayMs(policy, attempt, failure, random) };
}
