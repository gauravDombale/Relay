'use client';

import { rememberReturnPath } from '../lib/return-path.ts';

export function SignInLink({ next }: { readonly next: string | undefined }) {
  return (
    <a
      className="button"
      href="/auth/login"
      onClick={() => {
        rememberReturnPath(next);
      }}
    >
      Sign in
    </a>
  );
}
