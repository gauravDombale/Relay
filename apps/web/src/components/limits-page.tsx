'use client';

import { useCallback, useState } from 'react';
import { answer, api, withoutBody } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';
import { bytes } from '../lib/format.ts';
import { canManage } from '../lib/roles.ts';
import { listTaskTypes } from '../lib/workflows.ts';
import { ConfirmButton } from './dialog.tsx';
import { Labelled, NumberField } from './fields.tsx';
import { Notice } from './notice.tsx';
import { useRole } from './session.tsx';
import { useAction } from './use-action.ts';
import { useLoaded } from './use-loaded.ts';
import { usePolling } from './use-polling.ts';
import { useSend } from './use-send.ts';

type Limits =
  paths['/api/v1/tenants/{tenantId}/limits']['get']['responses']['200']['content']['application/json'];

const path = '/api/v1/tenants/{tenantId}/limits/task-types/{type}';
const tryAgain = 'Relay did not confirm this. You can safely try again.';
const never = () => false;

export function LimitsPage({ tenantId }: { readonly tenantId: string }) {
  const load = useCallback(
    async (_: unknown, signal: AbortSignal): Promise<Limits> => {
      const params = { path: { tenantId } };
      return (await answer(api.GET('/api/v1/tenants/{tenantId}/limits', { params, signal }))).data;
    },
    [tenantId],
  );
  const { data: limits, error, reload } = usePolling(load, never, 5_000);
  const mayChange = canManage(useRole(tenantId));
  return (
    <>
      <h1>Limits</h1>
      <Notice error={error} stale={limits !== undefined} />
      {limits === undefined && error === undefined && <p className="muted">Loading</p>}
      {limits !== undefined && (
        <>
          <Usage limits={limits} />
          <TaskTypes tenantId={tenantId} limits={limits} mayChange={mayChange} reload={reload} />
        </>
      )}
    </>
  );
}

function Usage({ limits }: { readonly limits: Limits }) {
  const { openRuns, activeTasks, readyTasks, storedBytes } = limits;
  const plain = (count: number) => count.toLocaleString();
  const rows = [
    { name: 'Open runs', ...openRuns, words: plain, full: 'Relay refuses new runs' },
    { name: 'Running tasks', ...activeTasks, words: plain, full: 'Other tasks wait' },
    {
      name: 'Tasks waiting for a worker',
      ...readyTasks,
      words: plain,
      full: 'Relay refuses new runs',
    },
    {
      name: 'Stored data',
      ...storedBytes,
      words: bytes,
      full: 'Relay refuses new runs, and changes to workflows',
    },
  ];
  return (
    <section aria-labelledby="usage">
      <h2 id="usage">Now</h2>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>What</th>
              <th className="number">Used</th>
              <th className="number">At most</th>
              <th>When it is used up</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ name, used, limit, words, full }) => (
              <tr key={name}>
                <td>{name}</td>
                <td className="number">{words(used)}</td>
                <td className="number">{words(limit)}</td>
                <td>{used >= limit ? <strong>{full} now</strong> : full}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function TaskTypes(props: {
  readonly tenantId: string;
  readonly limits: Limits;
  readonly mayChange: boolean;
  readonly reload: () => void;
}) {
  const { tenantId, limits, mayChange, reload } = props;
  const send = useSend();
  return (
    <section aria-labelledby="types">
      <h2 id="types">Limits by task type</h2>
      <p className="muted">
        How many tasks of one type may run at the same time, for example to spare another system.
      </p>
      {limits.taskTypes.length === 0 && <p>No task type has its own limit.</p>}
      {limits.taskTypes.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Task type</th>
                <th className="number">Running</th>
                <th className="number">At most</th>
                {mayChange && <th>Change</th>}
              </tr>
            </thead>
            <tbody>
              {limits.taskTypes.map(({ type, used, limit }) => (
                <tr key={type}>
                  <td>{type}</td>
                  <td className="number">{used}</td>
                  <td className="number">{limit}</td>
                  {mayChange && (
                    <td>
                      <ConfirmButton
                        label="Remove"
                        name={`Remove the limit of ${type}`}
                        title={`Remove the limit of ${type}?`}
                        confirm="Remove the limit"
                        unconfirmed={tryAgain}
                        onSettled={reload}
                        act={() =>
                          send((options) =>
                            withoutBody(
                              api.DELETE(path, {
                                ...options,
                                params: { path: { tenantId, type } },
                              }),
                            ),
                          )
                        }
                      >
                        <p>Waiting tasks of this type may then start at once.</p>
                      </ConfirmButton>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {mayChange && <SetLimit tenantId={tenantId} reload={reload} />}
    </section>
  );
}

function SetLimit(props: { readonly tenantId: string; readonly reload: () => void }) {
  const { tenantId, reload } = props;
  const load = useCallback(
    async (signal: AbortSignal) => {
      const types = await listTaskTypes(tenantId, signal);
      return [...new Set(types.map(({ type }) => type))];
    },
    [tenantId],
  );
  const { data: types = [] } = useLoaded(load);
  const send = useSend();
  const { busy, message, run } = useAction();
  const [type, setType] = useState('');
  const [most, setMost] = useState<number>();
  const save = async () => {
    if (most === undefined) return;
    const done = await run(
      () =>
        send((options) =>
          withoutBody(
            api.PUT(path, {
              ...options,
              params: { path: { tenantId, type } },
              body: { maxActive: most },
            }),
          ),
        ),
      tryAgain,
    );
    if (done) {
      setType('');
      setMost(undefined);
    }
    reload();
  };
  return (
    <form
      className="panel"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <h3>Set a limit</h3>
      <div className="fields">
        <Labelled label="Task type">
          {(ids) => (
            <select
              {...ids}
              required
              value={type}
              onChange={({ target }) => {
                setType(target.value);
              }}
            >
              <option value="">Choose one</option>
              {types.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          )}
        </Labelled>
        <NumberField
          label="Tasks at the same time"
          hint="Running tasks go on, so a lower limit takes effect as they end."
          required
          min={1}
          max={10_000}
          value={most}
          onChange={setMost}
        />
      </div>
      <p>
        <button type="submit" disabled={busy}>
          Set the limit
        </button>
      </p>
      <div role="status">{message}</div>
    </form>
  );
}
