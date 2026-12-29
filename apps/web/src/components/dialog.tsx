'use client';

import { useId, useLayoutEffect, useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { useAction } from './use-action.ts';

interface DialogProps {
  readonly title: string;
  /** The words on the button that does it. */
  readonly confirm: string;
  readonly busy: boolean;
  /** False while something is still missing. */
  readonly ready?: boolean;
  readonly message: string | undefined;
  readonly onConfirm: (form: FormData) => void;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** The browser's own dialog: it keeps the focus inside, closes with Escape, and gives it back. */
export function Dialog(props: DialogProps) {
  const { title, confirm, busy, ready = true, message, onConfirm, onClose, children } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  // Before the element is removed, or the focus would be lost.
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={id}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={() => {
        if (dialog.current?.open === false) onClose();
      }}
    >
      <form
        onSubmit={(event: SubmitEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (!busy) onConfirm(new FormData(event.currentTarget));
        }}
      >
        <h2 id={id}>{title}</h2>
        {children}
        <div role="alert">{message}</div>
        <p className="actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Back
          </button>
          <button type="submit" className="primary" disabled={busy || !ready}>
            {confirm}
          </button>
        </p>
      </form>
    </dialog>
  );
}

interface ConfirmButtonProps {
  readonly label: string;
  /** Tells apart buttons with the same label. It starts with the label. */
  readonly name?: string;
  readonly title: string;
  readonly confirm: string;
  readonly unconfirmed: string;
  readonly act: (form: FormData) => Promise<unknown>;
  /** After a success, and also after a failure, because the page may be out of date then. */
  readonly onSettled?: () => void;
  readonly children: ReactNode;
}

/** A button for a change that needs a second thought. */
export function ConfirmButton(props: ConfirmButtonProps) {
  const { label, name, title, confirm, unconfirmed, act, onSettled, children } = props;
  const [open, setOpen] = useState(false);
  const [tried, setTried] = useState(false);
  const { busy, message, run } = useAction();
  const close = () => {
    setOpen(false);
    if (tried) onSettled?.();
  };
  return (
    <>
      <button
        type="button"
        aria-label={name}
        onClick={() => {
          setTried(false);
          setOpen(true);
        }}
      >
        {label}
      </button>
      {open && (
        <Dialog
          title={title}
          confirm={confirm}
          busy={busy}
          message={tried ? message : undefined}
          onClose={close}
          onConfirm={(form) => {
            setTried(true);
            void run(() => act(form), unconfirmed).then((done) => {
              if (!done) return;
              setOpen(false);
              onSettled?.();
            });
          }}
        >
          {children}
        </Dialog>
      )}
    </>
  );
}
