'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

/** A table with a name. If it is wider than the screen, it can be scrolled with the keyboard. */
export function Table(props: { readonly label: string; readonly children: ReactNode }) {
  const { label, children } = props;
  const box = useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const element = box.current;
    if (element === null) return undefined;
    const observer = new ResizeObserver(() => {
      setScrolls(element.scrollWidth > element.clientWidth);
    });
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => {
      observer.disconnect();
    };
  }, []);
  // Only then, so that nobody has to step over tables that do not move.
  const region = scrolls ? { role: 'region', 'aria-label': label, tabIndex: 0 } : {};
  return (
    <div ref={box} className="scroll" {...region}>
      <table aria-label={label}>{children}</table>
    </div>
  );
}
