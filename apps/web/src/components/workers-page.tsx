'use client';

import { useCallback } from 'react';
import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { Notice } from './notice.tsx';
import { StatusLabel } from './status.tsx';
import { Time } from './time.tsx';
import { usePolling } from './use-polling.ts';

type Status =
  paths['/api/v1/tenants/{tenantId}/workers']['get']['responses']['200']['content']['application/json'];

const never = () => false;

export function WorkersPage({ tenantId }: { readonly tenantId: string }) {
  const load = useCallback(
    async (_: Status | undefined, signal: AbortSignal): Promise<Status> => {
      const options = { params: { path: { tenantId } }, signal };
      return (await answer(api.GET('/api/v1/tenants/{tenantId}/workers', options))).data;
    },
    [tenantId],
  );
  const { data, error } = usePolling(load, never, 5_000);
  return (
    <>
      <h1>Workers</h1>
      <p className="muted">
        Workers run the tasks of every workspace. The tasks counted here are only those of this one.
      </p>
      <Notice error={error} stale={data !== undefined} />
      {data === undefined && error === undefined && <p className="muted">Loading</p>}
      {data !== undefined && (
        <>
          <TaskTypes types={data.taskTypes} />
          <Workers workers={data.workers} />
        </>
      )}
    </>
  );
}

function TaskTypes({ types }: { readonly types: Status['taskTypes'] }) {
  return (
    <section aria-labelledby="types">
      <h2 id="types">Tasks of this workspace</h2>
      {types.length === 0 ? (
        <p>No task runs or waits for a worker now.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Task type</th>
                <th className="number">Running</th>
                <th className="number">Waiting for a worker</th>
                <th>Oldest waits since</th>
                <th>Workers that can run it</th>
              </tr>
            </thead>
            <tbody>
              {types.map(({ type, version, running, waiting, waitingSince, workers }) => (
                <tr key={`${type} ${version}`}>
                  <td>
                    {type} <span className="muted">v{version}</span>
                  </td>
                  <td className="number">{running}</td>
                  <td className="number">{waiting}</td>
                  <td>{waitingSince !== null && <Time at={waitingSince} />}</td>
                  <td>
                    {workers === 0 && waiting > 0 ? <StatusLabel name="NO_WORKER" /> : workers}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Workers({ workers }: { readonly workers: Status['workers'] }) {
  return (
    <section aria-labelledby="workers">
      <h2 id="workers">Workers of the last hour</h2>
      {workers.length === 0 ? (
        <p>No worker has reported in the last hour. Tasks wait until one runs.</p>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Worker</th>
                <th>State</th>
                <th className="number">Your tasks</th>
                <th className="number">Places</th>
                <th>Started</th>
                <th>Last report</th>
                <th>Can run</th>
              </tr>
            </thead>
            <tbody>
              {workers.map((worker) => (
                <tr key={worker.id}>
                  <td className="code" title={worker.id}>
                    {worker.id.slice(-8)}
                  </td>
                  <td>
                    <StatusLabel name={worker.state} />
                  </td>
                  <td className="number">{worker.running}</td>
                  <td className="number">{worker.slots}</td>
                  <td>
                    <Time at={worker.startedAt} />
                  </td>
                  <td>
                    <Time at={worker.lastSeenAt} />
                  </td>
                  <td className="details">
                    {worker.taskTypes.map(({ type, version }) => `${type} v${version}`).join(', ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
