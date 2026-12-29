'use client';

import { useCallback, useRef } from 'react';
import { ApiError, answer, api } from '../api/client.ts';
import { requestTimeoutMs } from '../lib/poll.ts';
import { useSession } from './session.tsx';

interface SendOptions {
  readonly headers: { readonly 'x-csrf-token': string };
  readonly signal: AbortSignal;
}
type Call<T> = (options: SendOptions) => Promise<{ data?: T; error?: unknown; response: Response }>;

/** Sends a change, with the proof that it comes from this page. Throws unless it succeeded. */
export function useSend(): <T>(call: Call<T>) => Promise<T> {
  const { csrfToken, user } = useSession();
  const token = useRef(csrfToken ?? '');
  const userId = user?.id;
  return useCallback(
    async <T>(call: Call<T>): Promise<T> => {
      const attempt = async () => {
        const headers = { 'x-csrf-token': token.current };
        const signal = AbortSignal.timeout(requestTimeoutMs);
        return (await answer(call({ headers, signal }))).data;
      };
      try {
        return await attempt();
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'CSRF_REJECTED') throw error;
        // The person signed in again in another tab. Nothing was changed yet, so ask once more,
        // but never in the name of someone else.
        const signal = AbortSignal.timeout(requestTimeoutMs);
        const { data: me } = await answer(api.GET('/api/v1/me', { signal }));
        if (me.csrfToken === null || me.user?.id !== userId) throw error;
        token.current = me.csrfToken;
        return attempt();
      }
    },
    [userId],
  );
}

/** What went wrong, for the person who pressed the button. */
export function explain(error: unknown): string {
  if (!(error instanceof ApiError)) return 'Relay did not answer. Please try again.';
  if (error.status === 401) {
    return 'You are signed out. Sign in again in another tab, then come back and try again.';
  }
  if (error.code === 'CSRF_REJECTED') {
    return 'Someone else is signed in now. Copy your work, then reload this page.';
  }
  if (error.status === 403) return 'Your role does not allow this.';
  if (error.code === 'LAST_OWNER') return 'A workspace must keep at least one owner.';
  return `${error.message}.`;
}
