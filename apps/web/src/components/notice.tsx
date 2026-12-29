'use client';

import { useEffect, useSyncExternalStore } from 'react';
import { ApiError } from '../api/client.ts';
import { describeFailure } from '../lib/failure.ts';
import { say } from '../lib/say.ts';

function watchConnection(onChange: () => void): () => void {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}
const isOnline = () => navigator.onLine;
const assumeOnline = () => true;

/** Says why there is nothing to see, or that what you see may be old. */
export function Notice({ error, stale }: { readonly error: unknown; readonly stale: boolean }) {
  const online = useSyncExternalStore(watchConnection, isOnline, assumeOnline);
  const status = error instanceof ApiError ? error.status : undefined;
  const failure = error === undefined ? undefined : describeFailure(status, online);
  const { title, text, again } = failure ?? { title: '', text: '', again: false };
  const more = again && stale ? `${text} What you see may be out of date.` : text;
  // Said once, however often Relay is asked in vain.
  const words = `${title} ${more}`.trim();
  useEffect(() => {
    if (words === '') return undefined;
    say(words);
    return () => {
      say('');
    };
  }, [words]);
  if (words === '') return null;
  return (
    <div className="notice">
      <strong>{title}</strong> {more}
    </div>
  );
}
