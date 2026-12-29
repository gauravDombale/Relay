'use client';

import { useState } from 'react';

/** A value to take along. Without HTTPS, browsers do not let a page copy, so it can be selected. */
export function Copyable({ value, name }: { readonly value: string; readonly name: string }) {
  const [copied, setCopied] = useState<boolean>();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <span className="copyable">
      <code>{value}</code>{' '}
      <button type="button" aria-label={`Copy ${name}`} onClick={() => void copy()}>
        Copy
      </button>{' '}
      <span role="status">
        {copied === true && 'Copied'}
        {copied === false && 'Not copied. Select the text instead'}
      </span>
    </span>
  );
}
