'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type SubmitEvent } from 'react';
import { api } from '../api/client.ts';
import { rememberedReturnPath, rememberReturnPath } from '../lib/return-path.ts';
import { Copyable } from './copy.tsx';
import { useSession } from './session.tsx';
import { useAction, useGo } from './use-action.ts';
import { useSend } from './use-send.ts';

/** The first page after signing in. Leads on to the page that somebody wanted to see. */
export function Workspaces() {
  const router = useRouter();
  const [next] = useState(rememberedReturnPath);
  useEffect(() => {
    rememberReturnPath(undefined);
    if (next !== undefined) router.replace(next);
  }, [next, router]);
  return next === undefined ? <WorkspaceList /> : <p className="muted">Loading</p>;
}

function WorkspaceList() {
  const { tenants, user } = useSession();
  return (
    <>
      <h1>Workspaces</h1>
      {tenants.length === 0 && (
        <p>You are not a member of any workspace yet. Create one, or ask to join one.</p>
      )}
      <ul className="cards">
        {tenants.map(({ id, name, role }) => (
          <li key={id}>
            <Link href={`/t/${id}/runs`}>{name}</Link>
            <span className="muted">{role}</span>
          </li>
        ))}
      </ul>
      <CreateWorkspace />
      {user && (
        <section aria-labelledby="join">
          <h2 id="join">Join a workspace</h2>
          <p>
            Send your user ID to an owner of the workspace:{' '}
            <Copyable value={user.id} name="your user ID" />
          </p>
        </section>
      )}
    </>
  );
}

function CreateWorkspace() {
  const { reload } = useSession();
  const send = useSend();
  const { go, leaving } = useGo();
  const { busy, message, run } = useAction();
  const create = async (name: string) => {
    const done = await run(async () => {
      const { id } = await send((options) =>
        api.POST('/api/v1/tenants', { ...options, body: { name } }),
      );
      go(`/t/${id}/workflows`);
    }, 'Relay did not confirm this. Look at the list above before you try again.');
    if (!done) reload();
  };
  return (
    <form
      className="row"
      onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        const name = new FormData(event.currentTarget).get('name');
        if (typeof name === 'string') void create(name.trim());
      }}
    >
      <label htmlFor="new-workspace">New workspace</label>
      <input
        id="new-workspace"
        name="name"
        placeholder="Name"
        required
        pattern=".*\S.*"
        title="At least one letter or digit"
        maxLength={100}
        autoComplete="off"
      />
      <button type="submit" disabled={busy || leaving}>
        Create
      </button>
      {message !== undefined && <p role="alert">{message}</p>}
    </form>
  );
}
