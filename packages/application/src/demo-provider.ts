import type { JsonObject } from '@relay/domain';

/**
 * A stand-in for an external provider. Its effects are committed before it answers, and are
 * independent of Relay's own transactions. If a call fails, the effect may have happened.
 */
export interface DemoProvider {
  /** Happens once for each key, however often it is called. */
  notify(
    key: string,
    request: JsonObject,
  ): Promise<{ readonly receipt: string; readonly duplicate: boolean }>;
  /** Happens again with every call. The reference only helps a person to look it up. */
  charge(reference: string, request: JsonObject): Promise<{ readonly receipt: string }>;
}
