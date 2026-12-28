'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { Notice } from './notice.tsx';
import { Time } from './time.tsx';
import { usePolling } from './use-polling.ts';

type FailedPage =
  paths['/api/v1/tenants/{tenantId}/failed-tasks']['get']['responses']['200']['content']['application/json'];

const never = () => false;

export function FailedTasks(props: {
  readonly tenantId: string;
  readonly cursor: string | undefined;
}) {
  const { tenantId, cursor } = props;
  const load = useCallback(
    async (_: FailedPage | undefined, signal: AbortSignal): Promise<FailedPage> => {
      const query = { limit: '25', ...(cursor !== undefined && { cursor }) };
      const options = { params: { path: { tenantId }, query }, signal };
      return (await answer(api.GET('/api/v1/tenants/{tenantId}/failed-tasks', options))).data;
    },
    [tenantId, cursor],
  );
  const { data: page, error } = usePolling(load, never, 5_000);
  return (
    <>
      <h1>Failed tasks</h1>
      <nav className="pages" aria-label="Workspace">
        <Link href={`/t/${tenantId}/runs`}>All runs</Link>
      </nav>
      <p className="muted">
        Tasks that Relay will not try again. A task stays in this list after a rerun.
      </p>
      <Notice error={error} stale={page !== undefined} />
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>No failed tasks here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Task</th>
                <th>Run</th>
                <th>Reason</th>
                <th className="number">Attempts</th>
                <th>Failed</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((task) => (
                <tr key={task.id}>
                  <td>
                    {task.nodeId} <span className="muted">{task.handlerType}</span>
                  </td>
                  <td>
                    <Link href={`/t/${tenantId}/runs/${task.runId}`} prefetch={false}>
                      {task.workflowName}
                    </Link>{' '}
                    <span className="muted">
                      v{task.version} · {task.runId.slice(-8)}
                    </span>
                  </td>
                  <td>
                    {task.error.code === 'REVIEW_REQUIRED' ? (
                      <>
                        <strong>Its effect may have happened.</strong> Check before running it
                        again.
                      </>
                    ) : (
                      <>
                        <span className="code">{task.error.code}</span> {task.error.message}
                      </>
                    )}
                  </td>
                  <td className="number">
                    {task.attempts} of {task.maxAttempts}
                  </td>
                  <td>
                    <Time at={task.failedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={`/t/${tenantId}/failed-tasks`}>Latest failures</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link
            href={`/t/${tenantId}/failed-tasks?cursor=${encodeURIComponent(page.nextCursor)}`}
            prefetch={false}
          >
            Earlier failures
          </Link>
        )}
      </nav>
    </>
  );
}
