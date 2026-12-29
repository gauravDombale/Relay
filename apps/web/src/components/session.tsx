'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createContext, use, useState, type ReactNode } from 'react';
import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { Notice } from './notice.tsx';
import { usePolling } from './use-polling.ts';

type Me = paths['/api/v1/me']['get']['responses']['200']['content']['application/json'];

const SessionContext = createContext<Me | undefined>(undefined);

export function useSession(): Me {
  const session = use(SessionContext);
  if (session === undefined) throw new Error('useSession needs SignedIn around it');
  return session;
}

const loadMe = async (_: Me | undefined, signal: AbortSignal): Promise<Me> =>
  (await answer(api.GET('/api/v1/me', { signal }))).data;
const once = () => true;
const sections = [
  { path: 'runs', label: 'Runs' },
  { path: 'workflows', label: 'Workflows' },
  { path: 'failed-tasks', label: 'Failed tasks' },
];

/** The person's role in a workspace, or undefined if they are not a member. */
export const useRole = (tenantId: string): string | undefined =>
  useSession().tenants.find(({ id }) => id === tenantId)?.role;

/** The frame of every page behind sign-in. Without a session, it leads to the sign-in page. */
export function SignedIn({ children }: { readonly children: ReactNode }) {
  const { data: me, error } = usePolling(loadMe, once, 2_000);
  const pathname = usePathname();
  const tenant = me?.tenants.find(({ id }) => pathname.startsWith(`/t/${id}/`));
  return (
    <>
      <header className="top">
        <Link href="/" className="brand">
          Relay
        </Link>
        {tenant && (
          <>
            <span className="workspace">{tenant.name}</span>
            <nav aria-label="Workspace">
              {sections.map(({ path, label }) => {
                const href = `/t/${tenant.id}/${path}`;
                const current = pathname === href ? 'page' : pathname.startsWith(`${href}/`);
                return (
                  <Link key={path} href={href} aria-current={current}>
                    {label}
                  </Link>
                );
              })}
            </nav>
          </>
        )}
        <span className="space" />
        {me && <span className="muted">{me.user?.displayName ?? me.user?.email}</span>}
        {me && <SignOut csrfToken={me.csrfToken} />}
      </header>
      <main>
        <Notice error={error} stale={false} />
        {me && <SessionContext value={me}>{children}</SessionContext>}
      </main>
    </>
  );
}

function SignOut({ csrfToken }: { readonly csrfToken: string | null }) {
  const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle');
  const signOut = async () => {
    setState('busy');
    try {
      const { status } = await fetch('/auth/logout', {
        method: 'POST',
        headers: { 'x-csrf-token': csrfToken ?? '' },
        signal: AbortSignal.timeout(10_000),
      });
      if (status !== 204 && status !== 401) throw new Error('Sign-out was refused');
      // A full page load, so nothing that was read before stays in memory.
      window.location.assign('/sign-in');
    } catch {
      setState('failed');
    }
  };
  return (
    <button type="button" disabled={state === 'busy'} onClick={() => void signOut()}>
      {state === 'failed' ? 'Still signed in. Try again' : 'Sign out'}
    </button>
  );
}
