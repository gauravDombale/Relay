'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import { api, withoutBody } from '../api/client.ts';
import { timeIn } from '../lib/format.ts';
import { writeJson } from '../lib/json.ts';
import { canOperate } from '../lib/roles.ts';
import { describeFiring, misfireWords, overlapWords } from '../lib/schedule-values.ts';
import { getSchedule, listFirings, type Schedule, type SchedulePath } from '../lib/schedules.ts';
import { ConfirmButton } from './dialog.tsx';
import { Notice } from './notice.tsx';
import { NextTime } from './schedule-list.tsx';
import { useRole } from './session.tsx';
import { Time } from './time.tsx';
import { useAction, useGo } from './use-action.ts';
import { usePolling } from './use-polling.ts';
import { useSend } from './use-send.ts';

const never = () => false;

export function SchedulePage(props: SchedulePath & { readonly cursor: string | undefined }) {
  const { tenantId, scheduleId, cursor } = props;
  const load = useCallback(
    (_: unknown, signal: AbortSignal) => getSchedule({ tenantId, scheduleId }, signal),
    [tenantId, scheduleId],
  );
  const { data: schedule, error, reload } = usePolling(load, never, 5_000);
  const mayChange = canOperate(useRole(tenantId));
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/schedules`}>All schedules</Link>
      </p>
      <h1>{schedule?.name ?? 'Schedule'}</h1>
      <Notice error={error} stale={schedule !== undefined} />
      {schedule === undefined && error === undefined && <p className="muted">Loading</p>}
      {schedule !== undefined && (
        <>
          {mayChange && <Actions tenantId={tenantId} schedule={schedule} reload={reload} />}
          <Facts tenantId={tenantId} schedule={schedule} />
          <Firings path={{ tenantId, scheduleId }} cursor={cursor} />
        </>
      )}
    </>
  );
}

function Actions(props: {
  readonly tenantId: string;
  readonly schedule: Schedule;
  readonly reload: () => void;
}) {
  const { tenantId, schedule, reload } = props;
  const path = { tenantId, scheduleId: schedule.id };
  const send = useSend();
  const { go, leaving } = useGo();
  const { busy, message, run } = useAction();
  const enableOrDisable = async () => {
    await run(
      () =>
        send((options) => {
          const all = { ...options, params: { path }, body: {} };
          return schedule.enabled
            ? api.POST('/api/v1/tenants/{tenantId}/schedules/{scheduleId}/disable', all)
            : api.POST('/api/v1/tenants/{tenantId}/schedules/{scheduleId}/enable', all);
        }),
      'Relay did not confirm this. You can safely try again.',
    );
    reload();
  };
  return (
    <div className="actions">
      <Link className="button" href={`/t/${tenantId}/schedules/${schedule.id}/edit`}>
        Change
      </Link>
      <button type="button" disabled={busy || leaving} onClick={() => void enableOrDisable()}>
        {schedule.enabled ? 'Disable' : 'Enable'}
      </button>
      <ConfirmButton
        label="Delete"
        title={`Delete ${schedule.name}?`}
        confirm="Delete the schedule"
        unconfirmed="Relay did not confirm this. You can safely try again."
        act={async () => {
          await send((options) =>
            withoutBody(
              api.DELETE('/api/v1/tenants/{tenantId}/schedules/{scheduleId}', {
                ...options,
                params: { path },
              }),
            ),
          );
          go(`/t/${tenantId}/schedules`);
        }}
      >
        <p>
          No further run starts, and the list of its times is deleted too. Its runs stay. To stop it
          for a while, disable it instead.
        </p>
      </ConfirmButton>
      <span role="status">{message}</span>
    </div>
  );
}

function Facts({ tenantId, schedule }: { readonly tenantId: string; readonly schedule: Schedule }) {
  const { workflowId, version, nextFireAt, enabled, timeZone, lastRunId } = schedule;
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const there =
    enabled && nextFireAt !== null && timeZone !== here ? timeIn(nextFireAt, timeZone) : undefined;
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Next</dt>
          <dd aria-live="polite">
            <NextTime {...schedule} />
            {there !== undefined && (
              <div className="muted">
                {there} in {timeZone}
              </div>
            )}
          </dd>
        </div>
        <div>
          <dt>Times</dt>
          <dd>
            <code>{schedule.cron}</code> in {timeZone}
          </dd>
        </div>
        <div>
          <dt>Workflow</dt>
          <dd>
            <Link href={`/t/${tenantId}/workflows/${workflowId}?version=${version}`}>
              {schedule.workflowName}
            </Link>{' '}
            v{version}
          </dd>
        </div>
        <div>
          <dt>Times missed while no scheduler runs</dt>
          <dd>{misfireWords[schedule.misfire]}</dd>
        </div>
        <div>
          <dt>If the previous run has not ended</dt>
          <dd>{overlapWords[schedule.overlap]}</dd>
        </div>
        {lastRunId !== null && (
          <div>
            <dt>Latest run</dt>
            <dd className="code">
              <Link href={`/t/${tenantId}/runs/${lastRunId}`}>{lastRunId}</Link>
            </dd>
          </div>
        )}
      </dl>
      <details>
        <summary>Input of its runs</summary>
        <pre className="scroll code">{writeJson(schedule.input)}</pre>
      </details>
    </>
  );
}

function Firings(props: { readonly path: SchedulePath; readonly cursor: string | undefined }) {
  const { cursor } = props;
  const { tenantId, scheduleId } = props.path;
  const load = useCallback(
    (_: unknown, signal: AbortSignal) => listFirings({ tenantId, scheduleId }, cursor, signal),
    [tenantId, scheduleId, cursor],
  );
  const { data: page, error } = usePolling(load, never, 5_000);
  const base = `/t/${tenantId}/schedules/${scheduleId}`;
  return (
    <section aria-labelledby="firings">
      <h2 id="firings">What happened</h2>
      <Notice error={error} stale={page !== undefined} />
      {page?.items.length === 0 && <p>No time of this schedule has come yet.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>What happened</th>
                <th>Run</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((firing) => (
                <tr key={firing.scheduledAt}>
                  <td>
                    <Time at={firing.scheduledAt} />
                  </td>
                  <td>
                    {describeFiring(firing)}
                    {firing.missedSince !== null && (
                      <div className="muted">
                        Stands for all times since <Time at={firing.missedSince} />
                      </div>
                    )}
                  </td>
                  <td>
                    {firing.runId !== null && (
                      <Link href={`/t/${tenantId}/runs/${firing.runId}`} prefetch={false}>
                        {firing.runId.slice(-8)}
                      </Link>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages of times">
        {cursor !== undefined && <Link href={base}>Latest times</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>
            Earlier times
          </Link>
        )}
      </nav>
    </section>
  );
}
