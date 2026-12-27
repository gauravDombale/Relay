/** FULL runs every task again. FROM_FAILED keeps the outputs of those that succeeded. */
export type RerunMode = 'FULL' | 'FROM_FAILED';

export interface AcknowledgementCheck {
  /** Tasks that somebody must check first. */
  readonly missing: readonly string[];
  /** Names that need no acknowledgement. The caller probably looked at another run. */
  readonly unneeded: readonly string[];
}

/** Compares the tasks whose effect may have happened with those that the caller has checked. */
export function checkAcknowledged(
  uncertain: readonly string[],
  acknowledged: readonly string[],
): AcknowledgementCheck {
  return {
    missing: uncertain.filter((node) => !acknowledged.includes(node)),
    unneeded: acknowledged.filter((node) => !uncertain.includes(node)),
  };
}
