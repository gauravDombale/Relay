import { DevLogin } from '../../components/dev-login.tsx';
import { readSettings } from '../../lib/settings.ts';

const problems: Readonly<Record<string, string>> = {
  SIGN_IN_FAILED: 'Signing in failed. Please start again.',
  SIGN_IN_UNAVAILABLE: 'Signing in is not available right now. Please try again later.',
};

interface SignInProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SignInPage({ searchParams }: SignInProps) {
  const { problem } = await searchParams;
  // Only known texts are shown, so a link cannot put its own words on this page.
  const message = typeof problem === 'string' ? problems[problem] : undefined;
  return (
    <main className="narrow">
      <h1>Relay</h1>
      {message !== undefined && (
        <div className="notice" role="alert">
          {message}
        </div>
      )}
      <p>
        <a className="button" href="/auth/login">
          Sign in
        </a>
      </p>
      {readSettings(process.env).devLogin && <DevLogin />}
    </main>
  );
}
