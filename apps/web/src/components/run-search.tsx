'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { ApiError } from '../api/client.ts';
import { isUuid } from '../lib/ids.ts';
import {
  firstDay,
  lastDay,
  readSearch,
  runStatuses,
  writeSearch,
  type RunSearch,
} from '../lib/run-search.ts';
import { statusOf } from '../lib/status.ts';
import { getWorkflow, listWorkflows } from '../lib/workflows.ts';
import { Labelled } from './fields.tsx';
import { useGo } from './use-action.ts';
import { useLoaded } from './use-loaded.ts';

interface Choices {
  readonly workflows: readonly { readonly id: string; readonly name: string }[];
  readonly more: boolean;
}

/** The newest workflows, and the chosen one although it may be older. */
async function loadChoices(
  tenantId: string,
  chosen: string | undefined,
  signal: AbortSignal,
): Promise<Choices> {
  const { items, nextCursor } = await listWorkflows(tenantId, undefined, signal, 100);
  const more = nextCursor !== null;
  if (chosen === undefined || items.some(({ id }) => id === chosen)) {
    return { workflows: items, more };
  }
  try {
    const older = await getWorkflow({ tenantId, workflowId: chosen }, signal);
    return { workflows: [...items, older], more };
  } catch (error) {
    // No such workflow here. The list of runs is then empty, which is the answer.
    if (error instanceof ApiError && error.status === 404) return { workflows: items, more };
    throw error;
  }
}

interface SearchProps {
  readonly tenantId: string;
  readonly search: RunSearch;
}

export function RunSearchForm({ tenantId, search }: SearchProps) {
  const base = `/t/${tenantId}/runs`;
  const applied = writeSearch(search);
  // As typed: while someone types a year, the day is not one that a search could use.
  const [form, setForm] = useState<{
    readonly applied: string;
    readonly values: Readonly<Record<string, string>>;
  }>({ applied, values: { ...search } });
  // The address changed, for example with the Back button, so the form follows it.
  if (form.applied !== applied) setForm({ applied, values: { ...search } });
  const { status = '', workflow = '', from = '', to = '' } = form.values;
  const set = (change: Readonly<Record<string, string>>) => {
    setForm({ applied, values: { ...form.values, ...change } });
  };
  const load = useCallback(
    (signal: AbortSignal) => loadChoices(tenantId, search.workflow, signal),
    [tenantId, search.workflow],
  );
  const { data: choices } = useLoaded(load);
  const known = choices?.workflows ?? [];
  const { go } = useGo();
  return (
    <form
      role="search"
      aria-label="Search runs"
      onSubmit={(event) => {
        event.preventDefault();
        go(`${base}${writeSearch(readSearch(form.values))}`);
      }}
    >
      <div className="search">
        <Labelled label="Status">
          {(ids) => (
            <select
              {...ids}
              value={status}
              onChange={({ target }) => {
                set({ status: target.value });
              }}
            >
              <option value="">Any</option>
              {runStatuses.map((name) => (
                <option key={name} value={name}>
                  {name === 'OPEN' ? 'Not finished' : statusOf(name).label}
                </option>
              ))}
            </select>
          )}
        </Labelled>
        <Labelled
          label="Workflow"
          {...(choices?.more && {
            hint: 'The newest 100. The page of a workflow leads to its runs.',
          })}
        >
          {(ids) => (
            <select
              {...ids}
              value={workflow}
              onChange={({ target }) => {
                set({ workflow: target.value });
              }}
            >
              <option value="">Any</option>
              {workflow !== '' && !known.some(({ id }) => id === workflow) && (
                <option value={workflow}>{workflow}</option>
              )}
              {known.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Labelled>
        <DayField
          label="Accepted from"
          value={from}
          min={firstDay}
          onChange={(day) => {
            set({ from: day });
          }}
        />
        <DayField
          label="Accepted until"
          value={to}
          min={from === '' ? firstDay : from}
          onChange={(day) => {
            set({ to: day });
          }}
        />
        <p className="actions">
          <button type="submit">Search</button>
          {applied !== '' && <Link href={base}>All runs</Link>}
        </p>
      </div>
    </form>
  );
}

function DayField(props: {
  readonly label: string;
  readonly value: string;
  readonly min: string;
  readonly onChange: (day: string) => void;
}) {
  const { label, value, min, onChange } = props;
  return (
    <Labelled label={label}>
      {(ids) => (
        <input
          {...ids}
          type="date"
          min={min}
          max={lastDay}
          value={value}
          onChange={({ target }) => {
            onChange(target.value);
          }}
        />
      )}
    </Labelled>
  );
}

/** Logs and programs name a run by its ID. */
export function OpenRun({ tenantId }: { readonly tenantId: string }) {
  const { go } = useGo();
  const [text, setText] = useState('');
  const [wrong, setWrong] = useState(false);
  return (
    <form
      aria-label="Open a run"
      onSubmit={(event) => {
        event.preventDefault();
        const id = text.trim().toLowerCase();
        setWrong(!isUuid(id));
        if (isUuid(id)) go(`/t/${tenantId}/runs/${id}`);
      }}
    >
      <div className="search">
        <Labelled
          label="Run ID"
          {...(wrong && { hint: <span className="wrong">This is not the full ID of a run.</span> })}
        >
          {(ids) => (
            <input
              {...ids}
              className="code"
              required
              autoComplete="off"
              spellCheck={false}
              aria-invalid={wrong}
              value={text}
              onChange={({ target }) => {
                setText(target.value);
                setWrong(false);
              }}
            />
          )}
        </Labelled>
        <p className="actions">
          <button type="submit">Open</button>
        </p>
      </div>
    </form>
  );
}
