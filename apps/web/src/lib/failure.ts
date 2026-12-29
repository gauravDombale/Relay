export interface Failure {
  readonly title: string;
  readonly text: string;
  /** Relay is asked again by itself. */
  readonly again: boolean;
}

/**
 * Why there is nothing new to see. `status` is undefined if no answer came. Must agree with
 * `isTemporary`, which decides whether Relay is asked again.
 */
export function describeFailure(status: number | undefined, online: boolean): Failure {
  if (status === 403 || status === 404) {
    const text = 'It does not exist, or you do not have access to it.';
    return { title: 'Not found.', text, again: false };
  }
  if (status === 429) {
    return { title: 'Too many requests.', text: 'Trying again in a moment.', again: true };
  }
  if (status !== undefined && status < 500 && status !== 408) {
    const text = 'Part of its address may be wrong. Open it again from the menu.';
    return { title: 'This page cannot be shown.', text, again: false };
  }
  if (!online) {
    const text = 'Trying again when the connection is back.';
    return { title: 'You are offline.', text, again: true };
  }
  return { title: 'Relay does not answer.', text: 'Trying again.', again: true };
}
