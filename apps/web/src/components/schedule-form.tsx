'use client';

import Link from 'next/link';
import { useCallback, useState, type ReactNode } from 'react';
import { ApiError, api } from '../api/client.ts';
import { sameJson } from '../lib/json.ts';
import { canOperate } from '../lib/roles.ts';
import {
  misfireWords,
  overlapWords,
  sameValues,
  type ScheduleValues,
} from '../lib/schedule-values.ts';
import { getSchedule, type Schedule } from '../lib/schedules.ts';
import { getVersion, getWorkflow, listVersions, listWorkflows } from '../lib/workflows.ts';
import { Labelled } from './fields.tsx';
import { InputFields, useUnreadable } from './input-fields.tsx';
import { Notice } from './notice.tsx';
import { Problems } from './problems.tsx';
import { useRole } from './session.tsx';
import { useAction, useGo } from './use-action.ts';
import { useLeaveGuard } from './use-leave-guard.ts';
import { useLoaded } from './use-loaded.ts';
import { useSend } from './use-send.ts';

/** Before a workflow is chosen, there is no version either. */
type Draft = Omit<ScheduleValues, 'version'> & { readonly version: number | undefined };

function Frame(props: {
  readonly tenantId: string;
  readonly title: string;
  readonly children: ReactNode;
}) {
  const { tenantId, title, children } = props;
  const role = useRole(tenantId);
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/schedules`}>All schedules</Link>
      </p>
      <h1>{title}</h1>
      {/* Without any role, the API answers that there is nothing to see. */}
      {role === undefined || canOperate(role) ? (
        children
      ) : (
        <p>Your role lets you look at schedules, but not change them.</p>
      )}
    </>
  );
}

export function NewSchedule(props: {
  readonly tenantId: string;
  readonly workflowId: string | undefined;
}) {
  const { tenantId, workflowId = '' } = props;
  const [start] = useState<Draft>(() => ({
    name: '',
    workflowId,
    version: undefined,
    cron: '',
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    misfire: 'FIRE_ONCE',
    overlap: 'SKIP',
    input: {},
  }));
  return (
    <Frame tenantId={tenantId} title="New schedule">
      <ScheduleForm tenantId={tenantId} start={start} stored={undefined} />
    </Frame>
  );
}

export function EditSchedule(props: { readonly tenantId: string; readonly scheduleId: string }) {
  const { tenantId, scheduleId } = props;
  const load = useCallback(
    (signal: AbortSignal) => getSchedule({ tenantId, scheduleId }, signal),
    [tenantId, scheduleId],
  );
  const { data: stored, error } = useLoaded(load);
  return (
    <Frame tenantId={tenantId} title={stored ? `Change ${stored.name}` : 'Change a schedule'}>
      <Notice error={error} stale={stored !== undefined} />
      {stored === undefined && error === undefined && <p className="muted">Loading</p>}
      {stored && <ScheduleForm tenantId={tenantId} start={stored} stored={stored} />}
    </Frame>
  );
}

const mostChoices = 100;
/** The names of the fields, by the place that a problem names. */
const fieldNames: Readonly<Record<string, string>> = {
  cron: 'Times',
  timeZone: 'Time zone',
  name: 'Name',
};

function ScheduleForm(props: {
  readonly tenantId: string;
  readonly start: Draft;
  /** Undefined for a new schedule. */
  readonly stored: Schedule | undefined;
}) {
  const { tenantId, start, stored } = props;
  const [draft, setDraft] = useState(start);
  const [base, setBase] = useState({ draft: start, revision: stored?.revision ?? 0 });
  const [conflict, setConflict] = useState<Schedule>();
  const [unreadable, onUnreadable] = useUnreadable();
  const send = useSend();
  const { go, leaving } = useGo();
  const { busy, message, problems, run } = useAction();
  const dirty = unreadable.size > 0 || !sameJson({ ...draft }, { ...base.draft });
  useLeaveGuard(dirty && !leaving);

  const first = start.workflowId;
  const loadChoices = useCallback(
    async (signal: AbortSignal) => {
      const { items, nextCursor } = await listWorkflows(tenantId, undefined, signal, mostChoices);
      const known = first === '' || items.some(({ id }) => id === first);
      const all = known
        ? items
        : [await getWorkflow({ tenantId, workflowId: first }, signal), ...items];
      return {
        items: all.filter((item) => item.latestVersion !== null),
        more: nextCursor !== null,
      };
    },
    [tenantId, first],
  );
  const { data: choices, error } = useLoaded(loadChoices);
  const chosen = choices?.items.find(({ id }) => id === draft.workflowId);
  const version = draft.version ?? chosen?.latestVersion ?? undefined;
  const change = (values: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...values }));
  };

  const save = async (revision: number) => {
    if (version === undefined) return;
    const values: ScheduleValues = { ...draft, name: draft.name.trim(), version };
    const { name, workflowId, cron, timeZone, misfire, overlap } = values;
    const body = {
      ...{ name, workflowId, version, cron, timeZone, misfire, overlap },
      input: { ...values.input },
    };
    const show = (id: string) => {
      go(`/t/${tenantId}/schedules/${id}`);
    };
    setConflict(undefined);
    if (stored === undefined) {
      await run(async () => {
        const path = { tenantId };
        const { id } = await send((options) =>
          api.POST('/api/v1/tenants/{tenantId}/schedules', { ...options, params: { path }, body }),
        );
        show(id);
      }, 'Relay did not confirm this. Try again: two schedules cannot have the same name.');
      return;
    }
    await run(async () => {
      const path = { tenantId, scheduleId: stored.id };
      const header = { 'if-match': `"${revision}"` };
      try {
        await send((options) =>
          api.PUT('/api/v1/tenants/{tenantId}/schedules/{scheduleId}', {
            ...options,
            params: { path, header },
            body,
          }),
        );
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'REVISION_MISMATCH') throw error;
        // It may be our own change, if only the answer to it was lost.
        const current = await getSchedule(path, AbortSignal.timeout(10_000));
        if (!sameValues(current, values)) {
          setConflict(current);
          return;
        }
      }
      show(stored.id);
    }, 'Relay did not confirm this. You can safely try again.');
  };

  if (choices === undefined) {
    return error === undefined ? (
      <p className="muted">Loading</p>
    ) : (
      <Notice error={error} stale={false} />
    );
  }
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save(base.revision);
      }}
    >
      <div className="fields">
        <Labelled label="Name">
          {(ids) => (
            <input
              {...ids}
              required
              pattern=".*\S.*"
              title="At least one letter or digit"
              maxLength={100}
              autoComplete="off"
              value={draft.name}
              onChange={({ target }) => {
                change({ name: target.value });
              }}
            />
          )}
        </Labelled>
        <Labelled
          label="Workflow"
          hint={
            choices.more
              ? `Only the newest ${mostChoices} are here. For another, start from its own page.`
              : 'Only published workflows can have a schedule.'
          }
        >
          {(ids) => (
            <select
              {...ids}
              required
              value={chosen?.id ?? ''}
              onChange={({ target }) => {
                const next = choices.items.find(({ id }) => id === target.value);
                change({
                  workflowId: target.value,
                  version: next?.latestVersion ?? undefined,
                  input: {},
                });
              }}
            >
              <option value="">Choose one</option>
              {choices.items.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
        </Labelled>
        {chosen && version !== undefined && (
          <VersionField
            key={chosen.id}
            tenantId={tenantId}
            workflowId={chosen.id}
            version={version}
            onChange={(next) => {
              change({ version: next });
            }}
          />
        )}
        <Labelled
          label="Times"
          hint={
            <>
              Minute, hour, day of the month, month, day of the week. <code>30 9 * * mon-fri</code>{' '}
              is 9:30 on working days, and <code>*/15 * * * *</code> is every 15 minutes.
            </>
          }
        >
          {(ids) => (
            <input
              {...ids}
              className="code"
              required
              minLength={9}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              value={draft.cron}
              onChange={({ target }) => {
                change({ cron: target.value });
              }}
            />
          )}
        </Labelled>
        <TimeZoneField
          value={draft.timeZone}
          onChange={(timeZone) => {
            change({ timeZone });
          }}
        />
        <Choice
          label="Times missed while no scheduler runs"
          words={misfireWords}
          value={draft.misfire}
          onChange={(misfire) => {
            change({ misfire });
          }}
        />
        <Choice
          label="If the previous run has not ended"
          words={overlapWords}
          value={draft.overlap}
          onChange={(overlap) => {
            change({ overlap });
          }}
        />
      </div>
      {chosen && version !== undefined && (
        <InputOfVersion
          key={`${chosen.id} ${version} ${base.revision}`}
          tenantId={tenantId}
          workflowId={chosen.id}
          version={version}
        >
          {(schema) => (
            <InputFields
              schema={schema}
              value={draft.input}
              unreadable={unreadable}
              onUnreadable={onUnreadable}
              onChange={(input) => {
                change({ input });
              }}
            />
          )}
        </InputOfVersion>
      )}
      {conflict && (
        <div className="notice" role="alert">
          <p>
            <strong>Someone else has changed this schedule.</strong> Nothing was saved. Their times
            are <code>{conflict.cron}</code> in {conflict.timeZone}, with v{conflict.version} of{' '}
            {conflict.workflowName}.
          </p>
          <p className="actions">
            <button
              type="button"
              onClick={() => {
                for (const path of unreadable.keys()) onUnreadable(path, undefined);
                setDraft(conflict);
                setBase({ draft: conflict, revision: conflict.revision });
                setConflict(undefined);
              }}
            >
              Take theirs, and drop mine
            </button>
            <button type="button" onClick={() => void save(conflict.revision)}>
              Save mine over theirs
            </button>
          </p>
        </div>
      )}
      <p>
        <button type="submit" className="primary" disabled={busy || leaving || unreadable.size > 0}>
          {stored === undefined ? 'Create the schedule' : 'Save'}
        </button>
      </p>
      <div role="status">{message}</div>
      <Problems
        problems={problems}
        nameOf={(path) => fieldNames[path] ?? path.replace(/^input\./, '')}
      />
    </form>
  );
}

function VersionField(props: {
  readonly tenantId: string;
  readonly workflowId: string;
  readonly version: number;
  readonly onChange: (version: number) => void;
}) {
  const { tenantId, workflowId, version, onChange } = props;
  const load = useCallback(
    (signal: AbortSignal) => listVersions({ tenantId, workflowId }, undefined, signal, mostChoices),
    [tenantId, workflowId],
  );
  const { data } = useLoaded(load);
  const numbers = new Set([version, ...(data?.items.map((item) => item.version) ?? [])]);
  return (
    <Labelled label="Version" hint="Publishing a newer version does not change the schedule.">
      {(ids) => (
        <select
          {...ids}
          value={version}
          onChange={({ target }) => {
            onChange(Number(target.value));
          }}
        >
          {[...numbers]
            .sort((a, b) => b - a)
            .map((number) => (
              <option key={number} value={number}>
                v{number}
              </option>
            ))}
        </select>
      )}
    </Labelled>
  );
}

function InputOfVersion(props: {
  readonly tenantId: string;
  readonly workflowId: string;
  readonly version: number;
  readonly children: (schema: unknown) => ReactNode;
}) {
  const { tenantId, workflowId, version, children } = props;
  const load = useCallback(
    (signal: AbortSignal) => getVersion({ tenantId, workflowId }, version, signal),
    [tenantId, workflowId, version],
  );
  const { data, error } = useLoaded(load);
  if (data !== undefined) return children(data.definition['inputSchema']);
  return error === undefined ? (
    <p className="muted">Loading</p>
  ) : (
    <Notice error={error} stale={false} />
  );
}

function TimeZoneField(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const { value, onChange } = props;
  const [zones] = useState(() => ['UTC', ...Intl.supportedValuesOf('timeZone')]);
  return (
    <Labelled
      label="Time zone"
      hint="A time that the clocks skip runs just after it. One that happens twice runs once."
    >
      {(ids) => (
        <>
          <input
            {...ids}
            required
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            list={`${ids.id}-zones`}
            value={value}
            onChange={({ target }) => {
              onChange(target.value.trim());
            }}
          />
          <datalist id={`${ids.id}-zones`}>
            {zones.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
        </>
      )}
    </Labelled>
  );
}

function Choice<T extends string>(props: {
  readonly label: string;
  readonly words: Readonly<Record<T, string>>;
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  const { label, words, value, onChange } = props;
  const isChoice = (text: string): text is T => Object.hasOwn(words, text);
  return (
    <Labelled label={label}>
      {(ids) => (
        <select
          {...ids}
          value={value}
          onChange={({ target }) => {
            if (isChoice(target.value)) onChange(target.value);
          }}
        >
          {Object.entries<string>(words).map(([name, text]) => (
            <option key={name} value={name}>
              {text}
            </option>
          ))}
        </select>
      )}
    </Labelled>
  );
}
