'use client';

import { useState, type ReactNode } from 'react';
import { ApiError, api } from '../api/client.ts';
import { canOperate, canWrite } from '../lib/roles.ts';
import { isFinished } from '../lib/status.ts';
import { ConfirmButton, Dialog } from './dialog.tsx';
import { Labelled } from './fields.tsx';
import { useRole } from './session.tsx';
import { useAction, useGo } from './use-action.ts';
import { useKey } from './use-key.ts';
import { useSend } from './use-send.ts';

interface RunControlsProps {
  readonly tenantId: string;
  readonly runId: string;
  readonly status: string;
}

/** The page shows the effect of a control when it reads the run again, not when it was asked. */
export function RunControls({ tenantId, runId, status }: RunControlsProps) {
  const send = useSend();
  if (!canWrite(useRole(tenantId)) || status === 'CANCELLING') return null;
  if (isFinished(status)) {
    return (
      <div className="actions">
        {status !== 'SUCCEEDED' && (
          <Rerun
            tenantId={tenantId}
            runId={runId}
            mode="FROM_FAILED"
            label="Continue in a new run"
            title="Continue in a new run?"
          >
            <p>
              The new run keeps the outputs of the tasks that succeeded, and runs all others. It
              uses the same version and input.
            </p>
          </Rerun>
        )}
        <Rerun
          tenantId={tenantId}
          runId={runId}
          mode="FULL"
          label="Run everything again"
          title="Run everything again?"
        >
          <p>
            The new run uses the same version and input.{' '}
            <strong>Every effect outside Relay happens again</strong>, also those of tasks that
            succeeded.
          </p>
        </Rerun>
      </div>
    );
  }
  return (
    <div className="actions">
      <PauseOrResume tenantId={tenantId} runId={runId} status={status} />
      <ConfirmButton
        label="Cancel"
        name="Cancel the run"
        title="Cancel this run?"
        confirm="Cancel the run"
        unconfirmed="Relay did not confirm this. You can safely try again."
        act={(form) => {
          const reason = form.get('reason');
          const given = typeof reason === 'string' ? reason.trim() : '';
          return send((options) =>
            api.POST('/api/v1/tenants/{tenantId}/runs/{runId}/cancel', {
              ...options,
              params: { path: { tenantId, runId } },
              body: given === '' ? {} : { reason: given },
            }),
          );
        }}
      >
        <p>
          No further task starts, and running tasks are asked to stop. Effects that already happened
          are not undone. A cancelled run cannot go on, but it can continue in a new run.
        </p>
        <Labelled label="Reason (optional)" hint="Everyone who can see the run can read it.">
          {(ids) => <input {...ids} name="reason" maxLength={200} autoComplete="off" />}
        </Labelled>
      </ConfirmButton>
    </div>
  );
}

function PauseOrResume({ tenantId, runId, status }: RunControlsProps) {
  const send = useSend();
  const { busy, message, run } = useAction();
  const [asked, setAsked] = useState<string>();
  const change = status === 'PAUSED' ? 'resume' : 'pause';
  const press = async () => {
    const options = { params: { path: { tenantId, runId } }, body: {} };
    const done = await run(
      () =>
        send((sending) =>
          change === 'resume'
            ? api.POST('/api/v1/tenants/{tenantId}/runs/{runId}/resume', { ...sending, ...options })
            : api.POST('/api/v1/tenants/{tenantId}/runs/{runId}/pause', { ...sending, ...options }),
        ),
      'Relay did not confirm this. You can safely try again.',
    );
    if (done) setAsked(status);
  };
  return (
    <>
      <button type="button" disabled={busy} onClick={() => void press()}>
        {change === 'resume' ? 'Resume' : 'Pause'}
      </button>
      <span role="status">
        {message ?? (asked === status && `Asked to ${change}. The page follows in a moment.`)}
      </span>
    </>
  );
}

interface RerunProps {
  readonly tenantId: string;
  readonly runId: string;
  readonly mode: 'FULL' | 'FROM_FAILED';
  readonly label: string;
  readonly title: string;
  readonly children: ReactNode;
}

/** Starts a new run from this one. Relay answers which effects somebody must check first. */
function Rerun({ tenantId, runId, mode, label, title, children }: RerunProps) {
  const send = useSend();
  const mayVouch = canOperate(useRole(tenantId));
  const { go, leaving } = useGo();
  const { busy, message, run } = useAction();
  // Kept while the dialog is closed, so opening it again cannot start a second run.
  const keyFor = useKey();
  const [open, setOpen] = useState(false);
  const [uncertain, setUncertain] = useState<readonly string[]>([]);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());

  const start = async () => {
    const acknowledge = uncertain.filter((node) => checked.has(node));
    const body = { mode, ...(acknowledge.length > 0 && { acknowledge }) };
    try {
      const started = await send((options) =>
        api.POST('/api/v1/tenants/{tenantId}/runs/{runId}/rerun', {
          ...options,
          params: { path: { tenantId, runId }, header: { 'idempotency-key': keyFor(body) } },
          body,
        }),
      );
      go(`/t/${tenantId}/runs/${started.id}`);
    } catch (error) {
      const asks = error instanceof ApiError && error.code === 'ACKNOWLEDGEMENT_REQUIRED';
      const nodes = asks ? error.problems.map(({ message: node }) => node) : [];
      if (nodes.length === 0) throw error;
      setUncertain(nodes);
    }
  };
  const allChecked = uncertain.every((node) => checked.has(node));
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setChecked(new Set());
          setOpen(true);
        }}
      >
        {label}
      </button>
      {open && (
        <Dialog
          title={title}
          confirm="Start the new run"
          busy={busy || leaving}
          ready={uncertain.length === 0 || (mayVouch && allChecked)}
          message={message}
          onClose={() => {
            setOpen(false);
          }}
          onConfirm={() => {
            void run(start, 'Relay did not confirm the start. Try again: it cannot start twice.');
          }}
        >
          {children}
          {uncertain.length > 0 && (
            <fieldset>
              <legend>Check these effects first</legend>
              <p>
                Relay does not know whether the effects of these tasks happened. In the new run they
                would happen again. Look at the other system, not at Relay.
              </p>
              {!mayVouch && (
                <p>
                  <strong>An admin or an owner must do this.</strong> Your role does not allow it.
                </p>
              )}
              {uncertain.map((node) => (
                <div key={node}>
                  {mayVouch ? (
                    <label>
                      <input
                        type="checkbox"
                        checked={checked.has(node)}
                        onChange={({ target }) => {
                          const next = new Set(checked);
                          if (target.checked) next.add(node);
                          else next.delete(node);
                          setChecked(next);
                        }}
                      />{' '}
                      I checked <strong>{node}</strong>, and it may run again
                    </label>
                  ) : (
                    <strong>{node}</strong>
                  )}
                </div>
              ))}
              {mayVouch && <p className="muted">The audit log records that you confirmed this.</p>}
            </fieldset>
          )}
        </Dialog>
      )}
    </>
  );
}
