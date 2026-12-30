import type { Metadata } from 'next';
import { DevLogin } from '../../components/dev-login.tsx';
import { SignInLink } from '../../components/sign-in-link.tsx';
import { readReturnPath } from '../../lib/return-path.ts';
import { readSettings } from '../../lib/settings.ts';

export const metadata: Metadata = { title: 'Sign in' };

const problems: Readonly<Record<string, string>> = {
  SIGN_IN_FAILED: 'Signing in failed. Please start again.',
  SIGN_IN_UNAVAILABLE: 'Signing in is not available right now. Please try again later.',
  TOO_MANY_REQUESTS: 'Too many attempts to sign in. Please wait a minute and try again.',
};

interface SignInProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SignInPage({ searchParams }: SignInProps) {
  const { problem, next } = await searchParams;
  // Only known texts are shown, so a link cannot put its own words on this page.
  const message = typeof problem === 'string' ? problems[problem] : undefined;
  const path = readReturnPath(next);
  return (
    <main id="content" className="narrow" tabIndex={-1}>
      <h1>Relay</h1>
      {message !== undefined && (
        <div className="notice" role="alert">
          {message}
        </div>
      )}
      <p>
        <SignInLink next={path} />
      </p>
      {readSettings(process.env).devLogin && <DevLogin next={path} />}
    </main>
  );
}
