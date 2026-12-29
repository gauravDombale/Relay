'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useState, type SubmitEvent } from 'react';
import { api } from '../api/client.ts';
import { canWrite } from '../lib/roles.ts';
import { listWorkflows } from '../lib/workflows.ts';
import { Notice } from './notice.tsx';
import { useRole } from './session.tsx';
import { Time } from './time.tsx';
import { useLoaded } from './use-loaded.ts';
import { explain, useSend } from './use-send.ts';

export function WorkflowList(props: {
  readonly tenantId: string;
  readonly cursor: string | undefined;
}) {
  const { tenantId, cursor } = props;
  const load = useCallback(
    (signal: AbortSignal) => listWorkflows(tenantId, cursor, signal),
    [tenantId, cursor],
  );
  const { data: page, error } = useLoaded(load);
  const role = useRole(tenantId);
  const base = `/t/${tenantId}/workflows`;
  return (
    <>
      <h1>Workflows</h1>
      <Notice error={error} stale={page !== undefined} />
      {canWrite(role) && <CreateWorkflow tenantId={tenantId} />}
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>No workflows here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Latest version</th>
                <th>Created</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map(({ id, name, latestVersion, createdAt }) => (
                <tr key={id}>
                  <td>
                    <Link href={`${base}/${id}`} prefetch={false}>
                      {name}
                    </Link>
                  </td>
                  <td>{latestVersion === null ? 'Not published' : `v${latestVersion}`}</td>
                  <td>
                    <Time at={createdAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={base}>Newest workflows</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>
            Older workflows
          </Link>
        )}
      </nav>
    </>
  );
}

function CreateWorkflow({ tenantId }: { readonly tenantId: string }) {
  const send = useSend();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const create = async (name: string) => {
    setBusy(true);
    setProblem(undefined);
    try {
      const { id } = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/workflows', {
          ...options,
          params: { path: { tenantId } },
          body: { name },
        }),
      );
      router.push(`/t/${tenantId}/workflows/${id}/edit`);
    } catch (error) {
      setProblem(explain(error));
      setBusy(false);
    }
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
      <label htmlFor="new-workflow">New workflow</label>
      <input
        id="new-workflow"
        name="name"
        placeholder="Name"
        required
        pattern=".*\S.*"
        title="At least one letter or digit"
        maxLength={100}
        autoComplete="off"
      />
      <button type="submit" disabled={busy}>
        Create
      </button>
      {problem !== undefined && <p role="alert">{problem}</p>}
    </form>
  );
}
