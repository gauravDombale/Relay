'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef } from 'react';
import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { duration } from '../lib/format.ts';
import { readSearch, toQuery, writeSearch, type RunSearch } from '../lib/run-search.ts';
import { say } from '../lib/say.ts';
import { Notice } from './notice.tsx';
import { OpenRun, RunSearchForm } from './run-search.tsx';
import { useRole } from './session.tsx';
import { StatusLabel } from './status.tsx';
import { Table } from './table.tsx';
import { Time } from './time.tsx';
import { usePolling } from './use-polling.ts';

type RunPage =
  paths['/api/v1/tenants/{tenantId}/runs']['get']['responses']['200']['content']['application/json'];

const never = () => false;

interface RunsProps {
  readonly tenantId: string;
  readonly search: RunSearch;
  readonly cursor: string | undefined;
}

export function RunsOverview(props: RunsProps) {
  const { tenantId, search } = props;
  const isMember = useRole(tenantId) !== undefined;
  return (
    <>
      <h1>Runs</h1>
      {isMember && (
        <div className="searches">
          <RunSearchForm tenantId={tenantId} search={search} />
          <OpenRun tenantId={tenantId} />
        </div>
      )}
      {/* A new search starts empty, so runs that do not match are never shown below it. */}
      <RunList key={writeSearch(search)} {...props} />
    </>
  );
}

function RunList({ tenantId, search, cursor }: RunsProps) {
  const { status, workflow, from, to } = search;
  const load = useCallback(
    async (_: RunPage | undefined, signal: AbortSignal): Promise<RunPage> => {
      const query = {
        ...toQuery(readSearch({ status, workflow, from, to })),
        limit: '25',
        ...(cursor !== undefined && { cursor }),
      };
      const params = { path: { tenantId }, query };
      return (await answer(api.GET('/api/v1/tenants/{tenantId}/runs', { params, signal }))).data;
    },
    [tenantId, status, workflow, from, to, cursor],
  );
  const { data: page, error } = usePolling(load, never, 5_000);
  const base = `/t/${tenantId}/runs`;
  const searching = writeSearch(search) !== '';
  const count = page?.items.length ?? 0;
  const more = typeof page?.nextCursor === 'string' ? 'More than ' : '';
  const result = count === 0 ? 'No run matches.' : `${more}${count} found.`;
  const isLoaded = page !== undefined;
  const latest = useRef(result);
  useEffect(() => {
    latest.current = result;
  });
  // Once for each search, and not again when the list is read again every few seconds.
  useEffect(() => {
    if (searching && isLoaded) say(latest.current);
  }, [searching, isLoaded]);
  return (
    <>
      <Notice error={error} stale={page !== undefined} />
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>{searching ? 'No run matches.' : 'No runs here.'}</p>}
      {page !== undefined && page.items.length > 0 && (
        <Table label="Runs">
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
        </Table>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={`${base}${writeSearch(search)}`}>Newest runs</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link href={`${base}${writeSearch(search, page.nextCursor)}`} prefetch={false}>
            Older runs
          </Link>
        )}
      </nav>
    </>
  );
}
