'use client';

import { useCallback, useState } from 'react';
import type { JsonObject } from '../lib/json.ts';
import { fitsForm, readFields } from '../lib/schema-form.ts';
import { ObjectFields, type OnUnreadable, type Unreadable } from './fields.tsx';

/** Keeps text that is not valid JSON yet, so that a form is not sent without it. */
export function useUnreadable(): readonly [Unreadable, OnUnreadable] {
  const [unreadable, setUnreadable] = useState<Unreadable>(new Map());
  const onUnreadable = useCallback<OnUnreadable>((path, text) => {
    setUnreadable((current) => {
      const next = new Map(current);
      if (text === undefined) next.delete(path);
      else next.set(path, text);
      return next;
    });
  }, []);
  return [unreadable, onUnreadable];
}

/** The input of a run, as a form or as JSON. */
export function InputFields(props: {
  /** The input schema of the workflow's version. */
  readonly schema: unknown;
  readonly value: JsonObject;
  readonly unreadable: Unreadable;
  readonly onUnreadable: OnUnreadable;
  readonly onChange: (value: JsonObject) => void;
}) {
  const { schema, value, unreadable } = props;
  const fields = readFields(schema);
  const [asJson, setAsJson] = useState(fields === undefined);
  return (
    <>
      {fields !== undefined && (
        <p>
          <button
            type="button"
            disabled={unreadable.size > 0 || (asJson && !fitsForm(fields, value))}
            onClick={() => {
              setAsJson(!asJson);
            }}
          >
            {asJson ? 'Use the form' : 'Write the input as JSON'}
          </button>
        </p>
      )}
      <ObjectFields {...props} label="Input" path="input" asJson={asJson} insist />
    </>
  );
}
