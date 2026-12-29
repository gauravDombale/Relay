'use client';

import { useState } from 'react';
import { descendantsOf, refuseName, type DraftTask } from '../lib/definition.ts';
import { withField, type JsonObject } from '../lib/json.ts';
import { effects, type TaskType } from '../lib/workflows.ts';
import {
  JsonField,
  Labelled,
  NumberField,
  ObjectFields,
  type OnUnreadable,
  type Unreadable,
} from './fields.tsx';

interface TaskFormProps {
  readonly index: number;
  readonly task: DraftTask;
  readonly tasks: readonly DraftTask[];
  readonly types: readonly TaskType[];
  readonly definition: JsonObject;
  readonly unreadable: Unreadable;
  readonly onUnreadable: OnUnreadable;
  readonly onRename: (name: string) => void;
  /** Undefined removes a field, so that its default applies. */
  readonly onChange: (fields: Readonly<Record<string, unknown>>) => void;
  readonly onRemove: () => void;
}

/** Leaves out what is empty, so that the draft holds only what the person chose. */
const orNothing = (value: JsonObject | readonly unknown[]) =>
  Object.keys(value).length === 0 ? undefined : value;

export function TaskForm(props: TaskFormProps) {
  const { index, task, tasks, types, onChange, unreadable, onUnreadable } = props;
  const path = `nodes[${index}]`;
  const own = types.findIndex(
    ({ type, version }) => type === task.type && version === task.handlerVersion,
  );
  const type = types[own];
  const json = { unreadable, onUnreadable };
  const setRetry = (field: string) => (value: number | undefined) => {
    onChange({ retry: orNothing(withField(task.retry, field, value)) });
  };
  return (
    <section className="panel" aria-labelledby="task">
      <h2 id="task">Task {task.id}</h2>
      <div className="fields">
        <NameField key={task.id} {...props} />
        <Labelled
          label="Type"
          hint={
            type === undefined
              ? 'Relay does not know this type.'
              : (effects[type.effectClass] ?? type.effectClass)
          }
        >
          {(ids) => (
            <select
              {...ids}
              value={own}
              onChange={({ target }) => {
                const next = types[Number(target.value)];
                if (next) onChange({ type: next.type, handlerVersion: next.version });
              }}
            >
              {own === -1 && (
                <option value={-1}>
                  {task.type} v{task.handlerVersion ?? '?'}
                </option>
              )}
              {types.map((item, at) => (
                <option key={at} value={at}>
                  {item.type} v{item.version}
                </option>
              ))}
            </select>
          )}
        </Labelled>
      </div>
      <ParentsField task={task} tasks={tasks} onChange={onChange} />
      <ObjectFields
        key={own}
        schema={type?.configSchema}
        label="Configuration"
        path={`${path}.config`}
        value={task.config}
        {...json}
        onChange={(value) => {
          onChange({ config: orNothing(value) });
        }}
      />
      <JsonField
        label="Input (JSON)"
        hint={
          <>
            To use the output of an earlier task:{' '}
            <code>{'{"page": {"$ref": {"from": "node", "node": "fetch", "path": ["body"]}}}'}</code>
            . To use the input of the run:{' '}
            <code>{'{"$ref": {"from": "run", "path": ["url"]}}'}</code>.
          </>
        }
        path={`${path}.input`}
        value={orNothing(task.input)}
        objectOnly
        {...json}
        onChange={(input) => {
          onChange({ input });
        }}
      />
      <fieldset>
        <legend>Time and retries</legend>
        <div className="fields">
          <NumberField
            label="Time limit of an attempt (ms)"
            fallback="60000"
            value={task.timeoutMs}
            onChange={(timeoutMs) => {
              onChange({ timeoutMs });
            }}
          />
          <NumberField
            label="Attempts"
            fallback="3"
            value={task.retry['maxAttempts']}
            onChange={setRetry('maxAttempts')}
          />
          <NumberField
            label="First wait (ms)"
            fallback="1000"
            value={task.retry['baseDelayMs']}
            onChange={setRetry('baseDelayMs')}
          />
          <NumberField
            label="Longest wait (ms)"
            fallback="60000"
            value={task.retry['maxDelayMs']}
            onChange={setRetry('maxDelayMs')}
          />
        </div>
      </fieldset>
      <p>
        <button type="button" onClick={props.onRemove}>
          Remove this task
        </button>
      </p>
    </section>
  );
}

/** Takes the name when the person is done, because a half-typed name may belong to another task. */
function NameField({ index, task, definition, onRename }: TaskFormProps) {
  const [name, setName] = useState(task.id);
  const problem = name === task.id ? undefined : refuseName(definition, index, name);
  const finish = () => {
    if (name !== task.id && problem === undefined) onRename(name);
  };
  return (
    <Labelled
      label="Name"
      hint={
        problem === undefined ? (
          'Other tasks refer to it by this name.'
        ) : (
          <span className="wrong">
            {problem} It is still called {task.id}.
          </span>
        )
      }
    >
      {(ids) => (
        <input
          {...ids}
          value={name}
          autoComplete="off"
          spellCheck={false}
          maxLength={63}
          aria-invalid={problem !== undefined}
          onChange={({ target }) => {
            setName(target.value);
          }}
          onBlur={finish}
          onKeyDown={({ key }) => {
            if (key === 'Enter') finish();
          }}
        />
      )}
    </Labelled>
  );
}

function ParentsField(props: Pick<TaskFormProps, 'task' | 'tasks' | 'onChange'>) {
  const { task, tasks, onChange } = props;
  const later = descendantsOf(tasks, task.id);
  const others = tasks.map(({ id }) => id).filter((id) => id !== task.id);
  // A name that no task has any more must stay visible, or nobody could remove it.
  const names = [...new Set([...others, ...task.dependsOn])];
  return (
    <fieldset>
      <legend>Runs after</legend>
      {names.length === 0 && <span className="muted">There is no other task yet.</span>}
      <div className="choices">
        {names.map((name) => {
          const chosen = task.dependsOn.includes(name);
          return (
            <label key={name}>
              <input
                type="checkbox"
                checked={chosen}
                disabled={!chosen && later.has(name)}
                onChange={() => {
                  const rest = task.dependsOn.filter((parent) => parent !== name);
                  onChange({ dependsOn: chosen ? rest : [...rest, name] });
                }}
              />
              {name}
              {!others.includes(name) && name !== task.id && ' (does not exist)'}
              {!chosen && later.has(name) && <span className="muted"> (runs later)</span>}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
