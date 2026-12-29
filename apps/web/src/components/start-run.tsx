'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useRef, useState } from 'react';
import { api, ApiError, isTemporary, type Problem } from '../api/client.ts';
import type { JsonObject } from '../lib/json.ts';
import { canWrite } from '../lib/roles.ts';
import { fitsForm, readFields } from '../lib/schema-form.ts';
import { loadVersion } from '../lib/workflows.ts';
import { ObjectFields } from './fields.tsx';
import { Notice } from './notice.tsx';
import { Problems } from './problems.tsx';
import { useRole } from './session.tsx';
import { useLoaded } from './use-loaded.ts';
import { explain, useSend } from './use-send.ts';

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

/** Works without HTTPS too, unlike `crypto.randomUUID`. */
const newKey = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

function StartForm(props: {
  readonly tenantId: string;
  readonly shown: NonNullable<Loaded['shown']>;
}) {
  const { tenantId, shown } = props;
  const { workflowId, version, definition } = shown;
  const schema = definition['inputSchema'];
  const fields = readFields(schema);
  const send = useSend();
  const router = useRouter();
  const [input, setInput] = useState<JsonObject>({});
  const [unreadable, setUnreadable] = useState<ReadonlyMap<string, string>>(new Map());
  const [asJson, setAsJson] = useState(fields === undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  // The same input keeps its key, so pressing Start again cannot start it a second time.
  const last = useRef({ text: '', key: '' });

  const start = async () => {
    const body = { version, input: { ...input } };
    const text = JSON.stringify(body);
    if (last.current.text !== text) last.current = { text, key: newKey() };
    const { key } = last.current;
    setBusy(true);
    setMessage(undefined);
    setProblems([]);
    try {
      const run = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/workflows/{workflowId}/runs', {
          ...options,
          params: { path: { tenantId, workflowId }, header: { 'idempotency-key': key } },
          body,
        }),
      );
      router.push(`/t/${tenantId}/runs/${run.id}`);
    } catch (error) {
      setBusy(false);
      if (error instanceof ApiError) setProblems(error.problems);
      setMessage(
        isTemporary(error)
          ? 'Relay did not confirm the start. Press Start again: the same input cannot start twice.'
          : explain(error),
      );
    }
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      {fields !== undefined && (
        <p>
          <button
            type="button"
            disabled={unreadable.size > 0 || (asJson && !fitsForm(fields, input))}
            onClick={() => {
              setAsJson(!asJson);
            }}
          >
            {asJson ? 'Use the form' : 'Write the input as JSON'}
          </button>
        </p>
      )}
      <ObjectFields
        schema={schema}
        label="Input"
        path="input"
        value={input}
        asJson={asJson}
        insist
        unreadable={unreadable}
        onUnreadable={(path, text) => {
          setUnreadable((current) => {
            const next = new Map(current);
            if (text === undefined) next.delete(path);
            else next.set(path, text);
            return next;
          });
        }}
        onChange={setInput}
      />
      <p>
        <button type="submit" className="primary" disabled={busy || unreadable.size > 0}>
          Start
        </button>
      </p>
      <div role="status">{message}</div>
      <Problems problems={problems} nameOf={(path) => path.replace(/^input\./, '')} />
    </form>
  );
}
