'use client';

import Link from 'next/link';
import { useCallback, useMemo, useRef, useState } from 'react';
import { api, ApiError, type Problem } from '../api/client.ts';
import {
  addTask,
  changeTask,
  mostTasks,
  readTasks,
  removeTask,
  renameTask,
  taskOfPath,
} from '../lib/definition.ts';
import { isObject, sameJson, withField, type JsonObject } from '../lib/json.ts';
import { requestTimeoutMs } from '../lib/poll.ts';
import { canWrite } from '../lib/roles.ts';
import { getDraft, getWorkflow, listTaskTypes, type TaskType } from '../lib/workflows.ts';
import { JsonField, NumberField } from './fields.tsx';
import { Graph } from './graph.tsx';
import { Notice } from './notice.tsx';
import { Problems } from './problems.tsx';
import { useRole } from './session.tsx';
import { TaskForm } from './task-form.tsx';
import { useLeaveGuard } from './use-leave-guard.ts';
import { useLoaded } from './use-loaded.ts';
import { explain, useSend } from './use-send.ts';

interface Path {
  readonly tenantId: string;
  readonly workflowId: string;
}

type Draft = Awaited<ReturnType<typeof getDraft>>;

export function EditorPage({ tenantId, workflowId }: Path) {
  const mayWrite = canWrite(useRole(tenantId));
  const load = useCallback(
    async (signal: AbortSignal) => {
      const path = { tenantId, workflowId };
      const [workflow, draft, types] = await Promise.all([
        getWorkflow(path, signal),
        getDraft(path, signal),
        listTaskTypes(tenantId, signal),
      ]);
      return { name: workflow.name, draft, types };
    },
    [tenantId, workflowId],
  );
  const { data, error } = useLoaded(load);
  return (
    <>
      <h1>
        {data?.name ?? 'Workflow'} <span className="muted">draft</span>
      </h1>
      <p>
        <Link href={`/t/${tenantId}/workflows/${workflowId}`}>Published versions</Link>
      </p>
      <Notice error={error} stale={data !== undefined} />
      {data === undefined && error === undefined && <p className="muted">Loading</p>}
      {data !== undefined && !mayWrite && (
        <p>Your role lets you look at workflows, not edit them.</p>
      )}
      {data !== undefined && mayWrite && (
        <Editor path={{ tenantId, workflowId }} draft={data.draft} types={data.types} />
      )}
    </>
  );
}

/** What the person is working on. Unreadable text belongs to a place in the definition. */
interface Work {
  readonly definition: JsonObject;
  readonly unreadable: ReadonlyMap<string, string>;
}

/** After task `removed` is gone, later tasks move up, and so do their places. */
function moveUnreadable(texts: Work['unreadable'], removed: number): Work['unreadable'] {
  return new Map(
    [...texts].flatMap(([path, text]) => {
      const index = taskOfPath(path);
      if (index === removed) return [];
      if (index === undefined || index < removed) return [[path, text]];
      return [[path.replace(/^nodes\[\d+\]/, `nodes[${index - 1}]`), text]];
    }),
  );
}

function Editor(props: {
  readonly path: Path;
  readonly draft: Draft;
  readonly types: readonly TaskType[];
}) {
  const { path, types } = props;
  const send = useSend();
  const [saved, setSaved] = useState<Pick<Draft, 'revision' | 'definition'>>(props.draft);
  const [work, setWork] = useState<Work>({
    definition: props.draft.definition,
    unreadable: new Map(),
  });
  /** Counts up when the whole draft is replaced, so that every field starts again. */
  const [generation, setGeneration] = useState(0);
  const [asJson, setAsJson] = useState(false);
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [published, setPublished] = useState<number>();
  const [problems, setProblems] = useState<readonly Problem[]>([]);
  const [theirs, setTheirs] = useState<Draft>();
  const panel = useRef<HTMLDivElement>(null);

  const { definition, unreadable } = work;
  const tasks = useMemo(() => readTasks(definition), [definition]);
  const dirty = unreadable.size > 0 || !sameJson(definition, saved.definition);
  useLeaveGuard(dirty);

  const change = (next: JsonObject) => {
    setWork((current) => ({ ...current, definition: next }));
    setPublished(undefined);
  };
  const onUnreadable = (place: string, text: string | undefined) => {
    setWork((current) => {
      const next = new Map(current.unreadable);
      if (text === undefined) next.delete(place);
      else next.set(place, text);
      return { ...current, unreadable: next };
    });
  };

  /** Saves over the given revision. Returns the new one, or undefined if someone else was first. */
  const save = async (over: number): Promise<number | undefined> => {
    if (over === saved.revision && sameJson(definition, saved.definition)) return over;
    try {
      const { revision } = await send((options) =>
        api.PATCH('/api/v1/tenants/{tenantId}/workflows/{workflowId}/draft', {
          ...options,
          params: { path, header: { 'if-match': `"${over}"` } },
          body: { definition: { ...definition } },
        }),
      );
      setSaved({ revision, definition: { ...definition } });
      return revision;
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'REVISION_MISMATCH') throw error;
      const current = await getDraft(path, AbortSignal.timeout(requestTimeoutMs));
      // An earlier try was saved, but its answer was lost.
      if (sameJson(current.definition, definition)) {
        setSaved(current);
        return current.revision;
      }
      setTheirs(current);
      return undefined;
    }
  };
  const act = async (action: () => Promise<string>) => {
    setBusy(true);
    setMessage('');
    setProblems([]);
    setPublished(undefined);
    setTheirs(undefined);
    try {
      setMessage(await action());
    } catch (error) {
      if (error instanceof ApiError) setProblems(error.problems);
      setMessage(explain(error));
    } finally {
      setBusy(false);
    }
  };
  const saveOver = (over: number) =>
    act(async () => ((await save(over)) === undefined ? '' : 'Saved.'));
  const check = () =>
    act(async () => {
      if ((await save(saved.revision)) === undefined) return '';
      await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/workflows/{workflowId}/validate', {
          ...options,
          params: { path },
        }),
      );
      return 'Saved. No problems found.';
    });
  const publish = () =>
    act(async () => {
      const revision = await save(saved.revision);
      if (revision === undefined) return '';
      const { version } = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/workflows/{workflowId}/publish', {
          ...options,
          params: { path, header: { 'if-match': `"${revision}"` } },
        }),
      );
      setPublished(version);
      return `This is version ${version} now.`;
    });
  const takeTheirs = (draft: Draft) => {
    setSaved(draft);
    setWork({ definition: draft.definition, unreadable: new Map() });
    setGeneration(generation + 1);
    setSelected(undefined);
    setTheirs(undefined);
    setMessage('This is the saved draft now.');
  };

  const open = (index: number) => {
    setSelected(index);
    // The panel exists only after the next drawing.
    requestAnimationFrame(() => panel.current?.focus());
  };
  const task = selected === undefined ? undefined : tasks?.[selected];
  const inForm = tasks !== undefined && !asJson;
  const base = `/t/${path.tenantId}/workflows/${path.workflowId}`;
  const nameOf = (place: string) => {
    const index = taskOfPath(place);
    const name = index === undefined ? undefined : tasks?.[index]?.id;
    return name === undefined ? place : place.replace(/^nodes\[\d+\]/, name);
  };
  return (
    <>
      <div className="actions">
        <button
          type="button"
          disabled={busy || !dirty || unreadable.size > 0}
          onClick={() => void saveOver(saved.revision)}
        >
          Save
        </button>
        <button type="button" disabled={busy || unreadable.size > 0} onClick={() => void check()}>
          Check
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || unreadable.size > 0}
          onClick={() => void publish()}
        >
          Publish
        </button>
        <span role="status">
          {message || (dirty ? 'Not saved yet.' : 'Everything is saved.')}{' '}
          {published !== undefined && (
            <Link href={`${base}/start?version=${published}`}>Start a run</Link>
          )}
        </span>
        <span className="space" />
        <button
          type="button"
          disabled={unreadable.size > 0 || tasks === undefined}
          onClick={() => {
            setAsJson(!asJson);
          }}
        >
          {inForm ? 'Edit as JSON' : 'Edit in the form'}
        </button>
      </div>
      {unreadable.size > 0 && (
        <p className="wrong">
          {[...unreadable.keys()].map((place) => nameOf(place) || 'The definition').join(', ')}:
          this is not valid JSON yet, so it cannot be saved.
        </p>
      )}
      {theirs !== undefined && (
        <div className="notice" role="alert">
          <p>
            <strong>Someone else saved this draft first.</strong> Your changes are still here, but
            they are not saved. Only one of the two can stay.
          </p>
          <p className="actions">
            <button type="button" disabled={busy} onClick={() => void saveOver(theirs.revision)}>
              Keep mine, replace theirs
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                takeTheirs(theirs);
              }}
            >
              Show theirs, drop mine
            </button>
          </p>
        </div>
      )}
      <Problems
        problems={problems}
        nameOf={nameOf}
        onOpen={(place) => {
          const index = taskOfPath(place);
          if (!inForm || index === undefined || tasks[index] === undefined) return undefined;
          return () => {
            open(index);
          };
        }}
      />
      {tasks === undefined && <p>Only the JSON view can show this draft in full.</p>}
      {!inForm && (
        <JsonField
          key={generation}
          label="Definition"
          path=""
          value={definition}
          optional={false}
          objectOnly
          rows={30}
          unreadable={unreadable}
          onUnreadable={onUnreadable}
          onChange={(next) => {
            if (isObject(next)) change(next);
          }}
        />
      )}
      {inForm && (
        <>
          <section aria-labelledby="graph">
            <h2 id="graph">Tasks</h2>
            <AddTask
              types={types}
              after={task?.id}
              full={tasks.length >= mostTasks}
              onAdd={(type) => {
                change(addTask(definition, type, task?.id));
                open(tasks.length);
              }}
            />
            <Graph tasks={tasks}>
              {({ id, type }, index) => (
                <button
                  type="button"
                  aria-pressed={index === selected}
                  onClick={() => {
                    open(index);
                  }}
                >
                  <strong title={id}>{id}</strong>
                  <span className="muted">{type}</span>
                </button>
              )}
            </Graph>
          </section>
          {task !== undefined && selected !== undefined && (
            <div ref={panel} tabIndex={-1} role="group" aria-label={`Task ${task.id}`}>
              <TaskForm
                key={`${generation}/${selected}`}
                index={selected}
                task={task}
                tasks={tasks}
                types={types}
                definition={definition}
                unreadable={unreadable}
                onUnreadable={onUnreadable}
                onRename={(name) => {
                  change(renameTask(definition, selected, name));
                }}
                onChange={(fields) => {
                  change(
                    Object.entries(fields).reduce(
                      (next, [field, value]) => changeTask(next, selected, field, value),
                      definition,
                    ),
                  );
                }}
                onRemove={() => {
                  setWork({
                    definition: removeTask(definition, selected),
                    unreadable: moveUnreadable(unreadable, selected),
                  });
                  setSelected(undefined);
                }}
              />
            </div>
          )}
          <Settings
            key={generation}
            definition={definition}
            unreadable={unreadable}
            onUnreadable={onUnreadable}
            onChange={change}
          />
        </>
      )}
    </>
  );
}

function AddTask(props: {
  readonly types: readonly TaskType[];
  readonly after: string | undefined;
  readonly full: boolean;
  readonly onAdd: (type: TaskType) => void;
}) {
  const { types, after, full, onAdd } = props;
  const [chosen, setChosen] = useState(0);
  const type = types[chosen];
  return (
    <div className="row">
      <label htmlFor="new-task">New task</label>
      <select
        id="new-task"
        value={chosen}
        onChange={({ target }) => {
          setChosen(Number(target.value));
        }}
      >
        {types.map((item, index) => (
          <option key={index} value={index}>
            {item.type} v{item.version}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={full || type === undefined}
        onClick={() => {
          if (type !== undefined) onAdd(type);
        }}
      >
        {after === undefined ? 'Add' : `Add after ${after}`}
      </button>
      {full && <span>A workflow can have at most {mostTasks} tasks.</span>}
    </div>
  );
}

function Settings(props: {
  readonly definition: JsonObject;
  readonly unreadable: Work['unreadable'];
  readonly onUnreadable: (path: string, text: string | undefined) => void;
  readonly onChange: (definition: JsonObject) => void;
}) {
  const { definition, unreadable, onUnreadable, onChange } = props;
  const set = (field: string) => (value: unknown) => {
    onChange(withField(definition, field, value));
  };
  return (
    <section aria-labelledby="settings">
      <h2 id="settings">Settings for every run</h2>
      <div className="fields">
        <NumberField
          label="Time limit of a run (ms)"
          hint="Relay cancels a run that is still open after this time."
          fallback="86400000 (24 h)"
          value={definition['runTimeoutMs']}
          onChange={set('runTimeoutMs')}
        />
        <NumberField
          label="Tasks at the same time"
          hint="At most this many tasks of one run work at once."
          fallback="No limit per run"
          value={definition['maxActiveTasks']}
          onChange={set('maxActiveTasks')}
        />
      </div>
      <JsonField
        label="Input that a run needs (JSON schema)"
        hint={
          <>
            The start form is made from this. Example:{' '}
            <code>
              {'{"type":"object","required":["url"],"properties":{"url":{"type":"string"}}}'}
            </code>
          </>
        }
        path="inputSchema"
        value={definition['inputSchema']}
        objectOnly
        unreadable={unreadable}
        onUnreadable={onUnreadable}
        onChange={set('inputSchema')}
      />
    </section>
  );
}
