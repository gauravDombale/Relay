'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import { canOperate } from '../lib/roles.ts';
import { listSchedules } from '../lib/schedules.ts';
import { Notice } from './notice.tsx';
import { useRole } from './session.tsx';
import { Time } from './time.tsx';
import { usePolling } from './use-polling.ts';

const never = () => false;

export function ScheduleList(props: {
  readonly tenantId: string;
  readonly cursor: string | undefined;
}) {
  const { tenantId, cursor } = props;
  const load = useCallback(
    (_: unknown, signal: AbortSignal) => listSchedules(tenantId, cursor, signal),
    [tenantId, cursor],
  );
  const { data: page, error } = usePolling(load, never, 5_000);
  const mayChange = canOperate(useRole(tenantId));
  const base = `/t/${tenantId}/schedules`;
  return (
    <>
      <h1>Schedules</h1>
      <Notice error={error} stale={page !== undefined} />
      {mayChange && (
        <p className="actions">
          <Link className="button" href={`${base}/new`}>
            New schedule
          </Link>
        </p>
      )}
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>No schedules here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Schedule</th>
                <th>Workflow</th>
                <th>Times</th>
                <th>Next</th>
                <th>Latest run</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((schedule) => (
                <tr key={schedule.id}>
                  <td>
                    <Link href={`${base}/${schedule.id}`} prefetch={false}>
                      {schedule.name}
                    </Link>
                  </td>
                  <td>
                    {schedule.workflowName} <span className="muted">v{schedule.version}</span>
                  </td>
                  <td>
                    <code>{schedule.cron}</code> <span className="muted">{schedule.timeZone}</span>
                  </td>
                  <td>
                    <NextTime {...schedule} />
                  </td>
                  <td>
                    {schedule.lastRunId !== null && (
                      <Link href={`/t/${tenantId}/runs/${schedule.lastRunId}`} prefetch={false}>
                        {schedule.lastRunId.slice(-8)}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={base}>Newest schedules</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>
            Older schedules
          </Link>
        )}
      </nav>
    </>
  );
}

export function NextTime(props: {
  readonly enabled: boolean;
  readonly nextFireAt: string | null;
  readonly waiting: number;
}) {
  const { enabled, nextFireAt, waiting } = props;
  return (
    <>
      {enabled ? nextFireAt !== null && <Time at={nextFireAt} /> : 'Disabled'}
      {waiting > 0 && <div>{waiting} waiting for a limit</div>}
    </>
  );
}
