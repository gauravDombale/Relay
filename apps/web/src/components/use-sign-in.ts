'use client';

import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import { signInPath } from '../lib/return-path.ts';

/** Leads to the sign-in page, and from there back to this one. */
export function useSignIn(): () => void {
  const router = useRouter();
  return useCallback(() => {
    router.replace(signInPath(`${window.location.pathname}${window.location.search}`));
  }, [router]);
}
