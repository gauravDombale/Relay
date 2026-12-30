'use client';

import { useState, type SubmitEvent } from 'react';

/** For local development. The API refuses it in production. */
export function DevLogin({ next }: { readonly next: string | undefined }) {
  const [problem, setProblem] = useState<string>();
  const signIn = async (name: string) => {
    setProblem(undefined);
    try {
      const { ok, status } = await fetch('/auth/dev-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
        signal: AbortSignal.timeout(10_000),
      });
      if (status === 429) {
        setProblem('Too many attempts to sign in. Please wait a minute and try again.');
        return;
      }
      if (!ok) throw new Error('The development login was refused');
      window.location.assign(next ?? '/');
    } catch {
      setProblem('That did not work. Use lowercase letters, digits and hyphens.');
    }
  };
  return (
    <form
      className="dev-login"
      onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        const name = new FormData(event.currentTarget).get('name');
        if (typeof name === 'string') void signIn(name);
      }}
    >
      <h2>Development login</h2>
      <p className="muted">Works without a password, on this computer only.</p>
      <label htmlFor="name">Name</label>
      <input id="name" name="name" required maxLength={40} autoComplete="off" />
      <button type="submit">Sign in with this name</button>
      {problem !== undefined && <p role="alert">{problem}</p>}
    </form>
  );
}
