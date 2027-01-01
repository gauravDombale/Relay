'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

/** A table with a name. If it is wider than the screen, it can be scrolled with the keyboard. */
export function Table(props: { readonly label: string; readonly children: ReactNode }) {
  const { label, children } = props;
  const box = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  const measure = useCallback(() => {
    const element = box.current;
    if (element !== null) setScrolls(element.scrollWidth > element.clientWidth);
  }, []);
  // Before the table is shown, so that it can be reached from the start.
  useLayoutEffect(measure);
  // And when the screen, a font or a row changes its size later.
  useEffect(() => {
    const element = box.current;
    if (element === null) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => {
      observer.disconnect();
    };
  }, [measure]);
  // Only then, so that nobody has to step over tables that do not move.
  const region = scrolls ? { role: 'region', 'aria-label': label, tabIndex: 0 } : {};
  return (
    <div ref={box} className="scroll" {...region}>
      <table aria-label={label}>{children}</table>
    </div>
  );
}
