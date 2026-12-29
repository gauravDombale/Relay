'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { api } from '../api/client.ts';
import type { JsonObject } from '../lib/json.ts';
import { canWrite } from '../lib/roles.ts';
import { loadVersion } from '../lib/workflows.ts';
import { InputFields, useUnreadable } from './input-fields.tsx';
import { Notice } from './notice.tsx';
import { Problems } from './problems.tsx';
import { useRole } from './session.tsx';
import { useAction, useGo } from './use-action.ts';
import { useKey } from './use-key.ts';
import { useLoaded } from './use-loaded.ts';
import { useSend } from './use-send.ts';

interface StartRunProps {
  readonly tenantId: string;
  readonly workflowId: string;
  readonly version: number | undefined;
}

type Loaded = Awaited<ReturnType<typeof loadVersion>>;

export function StartRun({ tenantId, workflowId, version }: StartRunProps) {
  const load = useCallback(
    (signal: AbortSignal) => loadVersion({ tenantId, workflowId }, version, signal),
    [tenantId, workflowId, version],
  );
  const { data, error } = useLoaded(load);
  const mayWrite = canWrite(useRole(tenantId));
  const shown = data?.shown;
  return (
    <>
      <h1>
        Start a run {data && `of ${data.workflow.name}`}{' '}
        {shown && <span className="muted">v{shown.version}</span>}
      </h1>
      <p>
        <Link href={`/t/${tenantId}/workflows/${workflowId}`}>Back to the workflow</Link>
      </p>
      <Notice error={error} stale={data !== undefined} />
      {data === undefined && error === undefined && <p className="muted">Loading</p>}
      {data?.shown === null && <p>This workflow is not published yet, so it cannot run.</p>}
      {shown && !mayWrite && <p>Your role lets you look at runs, but not start them.</p>}
      {shown && mayWrite && <StartForm tenantId={tenantId} shown={shown} />}
    </>
  );
}

function StartForm(props: {
  readonly tenantId: string;
  readonly shown: NonNullable<Loaded['shown']>;
}) {
  const { tenantId, shown } = props;
  const { workflowId, version, definition } = shown;
  const send = useSend();
  const { go, leaving } = useGo();
  const { busy, message, problems, run } = useAction();
  const [input, setInput] = useState<JsonObject>({});
  const [unreadable, onUnreadable] = useUnreadable();
  const keyFor = useKey();

  const start = () =>
    run(async () => {
      const body = { version, input: { ...input } };
      const started = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/workflows/{workflowId}/runs', {
          ...options,
          params: { path: { tenantId, workflowId }, header: { 'idempotency-key': keyFor(body) } },
          body,
        }),
      );
      go(`/t/${tenantId}/runs/${started.id}`);
    }, 'Relay did not confirm the start. Press Start again: the same input cannot start twice.');
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <InputFields
        schema={definition['inputSchema']}
        value={input}
        unreadable={unreadable}
        onUnreadable={onUnreadable}
        onChange={setInput}
      />
      <p>
        <button type="submit" className="primary" disabled={busy || leaving || unreadable.size > 0}>
          Start
        </button>
      </p>
      <div role="status">{message}</div>
      <Problems problems={problems} nameOf={(path) => path.replace(/^input\./, '')} />
    </form>
  );
}
