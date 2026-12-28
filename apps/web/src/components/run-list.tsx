'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { duration } from '../lib/format.ts';
import { Notice } from './notice.tsx';
import { StatusLabel } from './status.tsx';
import { Time } from './time.tsx';
import { usePolling } from './use-polling.ts';

type RunPage =
  paths['/api/v1/tenants/{tenantId}/runs']['get']['responses']['200']['content']['application/json'];

const never = () => false;

export function RunList(props: { readonly tenantId: string; readonly cursor: string | undefined }) {
  const { tenantId, cursor } = props;
  const load = useCallback(
    async (_: RunPage | undefined, signal: AbortSignal): Promise<RunPage> => {
      const query = { limit: '25', ...(cursor !== undefined && { cursor }) };
      const params = { path: { tenantId }, query };
      return (await answer(api.GET('/api/v1/tenants/{tenantId}/runs', { params, signal }))).data;
    },
    [tenantId, cursor],
  );
  const { data: page, error } = usePolling(load, never, 5_000);
  return (
    <>
      <h1>Runs</h1>
      <nav className="pages" aria-label="Workspace">
        <Link href={`/t/${tenantId}/failed-tasks`}>Failed tasks</Link>
      </nav>
      <Notice error={error} stale={page !== undefined} />
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>No runs here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Run</th>
                <th>Status</th>
                <th className="number">Tasks done</th>
                <th>Accepted</th>
                <th className="number">Took</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((run) => (
                <tr key={run.id}>
                  <td>
                    <Link href={`/t/${tenantId}/runs/${run.id}`} prefetch={false}>
                      {run.workflowName}
                    </Link>{' '}
                    <span className="muted">
                      v{run.version} · {run.id.slice(-8)}
                    </span>
                  </td>
                  <td>
                    <StatusLabel name={run.status} />
                  </td>
                  <td className="number">
                    {run.succeeded} of {run.total}
                  </td>
                  <td>
                    <Time at={run.createdAt} />
                  </td>
                  <td className="number">
                    {run.finishedAt === null
                      ? ''
                      : duration(Date.parse(run.finishedAt) - Date.parse(run.createdAt))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={`/t/${tenantId}/runs`}>Newest runs</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link
            href={`/t/${tenantId}/runs?cursor=${encodeURIComponent(page.nextCursor)}`}
            prefetch={false}
          >
            Older runs
          </Link>
        )}
      </nav>
    </>
  );
}
