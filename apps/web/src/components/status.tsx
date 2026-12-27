import type { ReactNode } from 'react';
import { statusOf, type Tone } from '../lib/status.ts';

const paths: Readonly<Record<Tone, ReactNode>> = {
  good: <path d="M3.5 8.5l3 3 6-7" />,
  active: <path d="M5.5 3.5l6.5 4.5-6.5 4.5z" />,
  waiting: <path d="M8 4v4.2l2.8 1.8M8 1.8a6.2 6.2 0 100 12.4A6.2 6.2 0 008 1.8z" />,
  serious: <path d="M8 3v6M8 12.4v.2" />,
  critical: <path d="M4 4l8 8M12 4l-8 8" />,
  neutral: <path d="M3.5 8h9" />,
};

export function ToneIcon({ tone }: { readonly tone: Tone }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" aria-hidden="true">
      {paths[tone]}
    </svg>
  );
}

/** The colour repeats what the icon and the words already say. */
export function StatusLabel({ name }: { readonly name: string }) {
  const { label, tone } = statusOf(name);
  return (
    <span className="status" data-status={name}>
      <span className={`badge tone-${tone}`}>
        <ToneIcon tone={tone} />
      </span>
      {label}
    </span>
  );
}
