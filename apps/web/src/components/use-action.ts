'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useState, useTransition } from 'react';
import { ApiError, isUnconfirmed, type Problem } from '../api/client.ts';
import { explain } from './use-send.ts';

interface Outcome {
  readonly busy: boolean;
  /** Why it did not work, or undefined. */
  readonly message: string | undefined;
  readonly problems: readonly Problem[];
}
const nothing: Outcome = { busy: false, message: undefined, problems: [] };

export interface Action extends Outcome {
  /**
   * Does the work and says whether it succeeded. `unconfirmed` is what to tell the person when
   * nobody knows whether the change was made.
   */
  readonly run: (work: () => Promise<unknown>, unconfirmed: string) => Promise<boolean>;
}

/** One change that a person asks for, such as pressing a button. */
export function useAction(): Action {
  const [outcome, setOutcome] = useState(nothing);
  const run = useCallback(async (work: () => Promise<unknown>, unconfirmed: string) => {
    setOutcome({ ...nothing, busy: true });
    try {
      await work();
      setOutcome(nothing);
      return true;
    } catch (error) {
      setOutcome({
        busy: false,
        message: isUnconfirmed(error) ? unconfirmed : explain(error),
        problems: error instanceof ApiError ? error.problems : [],
      });
      return false;
    }
  }, []);
  return { ...outcome, run };
}

/** Goes to another page. `leaving` is true until it is there, so nothing can be sent twice. */
export function useGo(): { readonly go: (href: string) => void; readonly leaving: boolean } {
  const router = useRouter();
  const [leaving, startLeaving] = useTransition();
  const go = useCallback(
    (href: string) => {
      startLeaving(() => {
        router.push(href);
      });
    },
    [router],
  );
  return { go, leaving };
}
