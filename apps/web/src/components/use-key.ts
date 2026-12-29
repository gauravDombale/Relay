'use client';

import { useCallback, useRef } from 'react';

/** Works without HTTPS too, unlike `crypto.randomUUID`. */
const newKey = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');

/** An idempotency key. The same request keeps its key, so asking again cannot do it twice. */
export function useKey(): (request: unknown) => string {
  const last = useRef({ text: '', key: '' });
  return useCallback((request) => {
    const text = JSON.stringify(request);
    if (last.current.text !== text) last.current = { text, key: newKey() };
    return last.current.key;
  }, []);
}
