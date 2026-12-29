'use client';

import { useMemo, type ReactNode } from 'react';
import { layOut, taskHeight, taskWidth, type GraphTask } from '../lib/graph.ts';

interface GraphProps<T extends GraphTask> {
  readonly tasks: readonly T[];
  readonly children: (task: T, index: number) => ReactNode;
}

/**
 * Tasks from left to right in the order in which they run. The arrows are only for the eye: each
 * task also says in words what it waits for.
 */
export function Graph<T extends GraphTask>({ tasks, children }: GraphProps<T>) {
  const layout = useMemo(() => layOut(tasks), [tasks]);
  if (tasks.length === 0) return <p>There are no tasks yet.</p>;
  const { width, height } = layout;
  return (
    <div className="scroll" role="region" aria-label="Graph of the tasks" tabIndex={0}>
      <div className="graph" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            <marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8">
              <path d="M0 0.5L7.5 4L0 7.5z" />
            </marker>
          </defs>
          {layout.arrows.map(({ from, to, path, backwards }) => (
            <path
              key={`${from}-${to}`}
              className={backwards ? 'arrow backwards' : 'arrow'}
              d={path}
              markerEnd="url(#arrow)"
            />
          ))}
        </svg>
        <ul>
          {tasks.map((task, index) => {
            const { left = 0, top = 0 } = layout.tasks[index] ?? {};
            return (
              <li
                key={index}
                className="graph-task"
                data-task={task.id}
                style={{ left, top, width: taskWidth, height: taskHeight }}
              >
                {children(task, index)}
                {task.dependsOn.length > 0 && (
                  <span className="only-read">after {task.dependsOn.join(', ')}</span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
