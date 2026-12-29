'use client';

import Link from 'next/link';
import { useMemo, useState } from 'react';
import { describeEvent } from '../lib/events.ts';
import { duration } from '../lib/format.ts';
import { shownState, type RunView } from '../lib/run-view.ts';
import { buildLanes } from '../lib/timeline.ts';
import { Graph } from './graph.tsx';
import { Notice } from './notice.tsx';
import { RunControls } from './run-controls.tsx';
import { StatusLabel } from './status.tsx';
import { Time } from './time.tsx';
import { AttemptTable, Timeline } from './timeline.tsx';
import { useRun, useServerTime } from './use-run.ts';

export function RunPage(props: { readonly tenantId: string; readonly runId: string }) {
  const { tenantId, runId } = props;
  const { data: view, error } = useRun(tenantId, runId);
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/runs`}>All runs</Link>
      </p>
      {view === undefined && <h1>Run</h1>}
      <Notice error={error} stale={view !== undefined} />
      {view === undefined && error === undefined && <p className="muted">Loading</p>}
      {view !== undefined && (
        <RunDetails tenantId={tenantId} view={view} current={error === undefined} />
      )}
    </>
  );
}

function RunDetails(props: {
  readonly tenantId: string;
  readonly view: RunView;
  /** False while Relay does not answer. Then the clock stands still, like everything else. */
  readonly current: boolean;
}) {
  const { tenantId, view, current } = props;
  const { run, tasks, events } = view;
  const lanes = useMemo(() => buildLanes(tasks, events), [tasks, events]);
  const now = useServerTime(view.serverTime, current && view.run.finishedAt === null);
  const byNode = new Map(tasks.map((task) => [task.nodeId, task]));
  const from = Date.parse(run.createdAt);
  const latest = Date.parse(events.at(-1)?.at ?? run.createdAt);
  const to = run.finishedAt === null ? Math.max(latest, now) : latest;
  const lost = lanes.some(({ attempts }) =>
    attempts.some(({ outcome }) => outcome === 'LEASE_EXPIRED'),
  );
  return (
    <>
      <h1>
        {run.workflowName} <span className="muted">v{run.version}</span>
      </h1>
      <p>
        <Link href={`/t/${tenantId}/workflows/${run.workflowId}?version=${run.version}`}>
          Show this version of the workflow
        </Link>
      </p>
      <RunControls tenantId={tenantId} runId={run.id} status={run.status} />
      <dl className="facts">
        <div>
          <dt>Status</dt>
          <dd aria-live="polite">
            <StatusLabel name={run.status} />
          </dd>
        </div>
        <div>
          <dt>Tasks done</dt>
          <dd>
            {run.succeeded} of {run.total}
          </dd>
        </div>
        <div>
          <dt>{run.finishedAt === null ? 'Running for' : 'Took'}</dt>
          <dd>{duration(to - from)}</dd>
        </div>
        <div>
          <dt>Accepted</dt>
          <dd>
            <Time at={run.createdAt} />
          </dd>
        </div>
        <div>
          <dt>Run ID</dt>
          <dd className="code">{run.id}</dd>
        </div>
        {run.rerunOf !== null && (
          <div>
            <dt>{run.rerunMode === 'FULL' ? 'Repeats' : 'Continues'}</dt>
            <dd className="code">
              <Link href={`/t/${tenantId}/runs/${run.rerunOf}`}>{run.rerunOf}</Link>
            </dd>
          </div>
        )}
        {run.cancelReason !== null && (
          <div>
            <dt>Reason for the cancel</dt>
            <dd>
              {run.cancelReason === 'RUN_TIMEOUT'
                ? 'The run passed its time limit'
                : run.cancelReason}
            </dd>
          </div>
        )}
      </dl>
      <section aria-labelledby="graph">
        <h2 id="graph">Graph</h2>
        <Graph tasks={view.graph}>
          {({ id }) => (
            <>
              <strong title={id}>{id}</strong>
              <StatusLabel name={shownState(byNode.get(id), run.status === 'PAUSED')} />
            </>
          )}
        </Graph>
      </section>
      <section aria-labelledby="timeline">
        <h2 id="timeline">Timeline</h2>
        <Timeline
          lanes={lanes}
          tasks={tasks}
          paused={run.status === 'PAUSED'}
          from={from}
          to={to}
        />
        {lost && (
          <p className="muted">
            A worker was lost, so Relay gave its task to another attempt. If the lost worker still
            reports a result, Relay rejects it, and nothing on this page changes.
          </p>
        )}
        <details>
          <summary>Attempts as a table</summary>
          <AttemptTable lanes={lanes} from={from} to={to} />
        </details>
      </section>
      <EventList events={events} from={from} />
    </>
  );
}

const eventsShown = 100;

function EventList(props: { readonly events: RunView['events']; readonly from: number }) {
  const { events, from } = props;
  const [all, setAll] = useState(false);
  const shown = all ? events : events.slice(-eventsShown);
  return (
    <section aria-labelledby="events">
      <h2 id="events">Events</h2>
      {shown.length < events.length && (
        <button
          type="button"
          onClick={() => {
            setAll(true);
          }}
        >
          Show {events.length - shown.length} earlier events
        </button>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th className="number">No.</th>
              <th className="number">After</th>
              <th>What happened</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((event) => (
              <tr key={event.seq}>
                <td className="number muted">{event.seq}</td>
                <td className="number" title={event.at}>
                  {duration(Date.parse(event.at) - from)}
                </td>
                <td>{describeEvent(event)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
