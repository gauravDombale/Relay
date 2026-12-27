'use client';

import { useState } from 'react';
import { shortId } from '../lib/events.ts';
import { duration, tickLabel, ticks } from '../lib/format.ts';
import type { RunView } from '../lib/run-view.ts';
import { statusOf } from '../lib/status.ts';
import { place, type Attempt, type Lane } from '../lib/timeline.ts';
import { StatusLabel, ToneIcon } from './status.tsx';

interface TimelineProps {
  readonly lanes: readonly Lane[];
  readonly tasks: RunView['tasks'];
  readonly paused: boolean;
  readonly from: number;
  readonly to: number;
}

const percent = (value: number) => `${value.toFixed(3)}%`;
const outcomes = ['SUCCEEDED', 'RUNNING', 'LEASE_EXPIRED', 'TIMEOUT', 'FAILED', 'CANCELLED'];

/** No worker will take a ready task of a paused run, so "waiting for a worker" would mislead. */
function shownState(task: RunView['tasks'][number] | undefined, paused: boolean): string {
  if (task === undefined) return '';
  if (task.imported) return 'IMPORTED';
  if (paused && task.state === 'READY') return 'PAUSED';
  return task.held ? 'HELD' : task.state;
}

/** One row per task and one bar per attempt, on a shared time axis. */
export function Timeline({ lanes, tasks, paused, from, to }: TimelineProps) {
  const [active, setActive] = useState<string>();
  const span = Math.max(to - from, 1_000);
  const end = from + span;
  const used = new Set(lanes.flatMap(({ attempts }) => attempts.map(({ outcome }) => outcome)));
  const known = outcomes.filter((outcome) => used.has(outcome));
  const marks = ticks(span);
  return (
    <div className="timeline">
      <ul className="legend" aria-label="Legend">
        {known.map((outcome) => (
          <li key={outcome}>
            <StatusLabel name={outcome} />
          </li>
        ))}
        <li>
          <span className="wait-key" aria-hidden="true" /> Waiting
        </li>
      </ul>
      <ul className="lanes" aria-label="Tasks">
        {lanes.map((lane, index) => (
          <li key={lane.taskId} className="lane" data-node={lane.nodeId}>
            <div className="lane-name">
              <strong title={lane.nodeId}>{lane.nodeId}</strong>
              <StatusLabel name={shownState(tasks[index], paused)} />
            </div>
            <div className="plot">
              {marks.map((mark) => (
                <span
                  key={mark}
                  className="grid"
                  style={{ left: percent((mark / span) * 100) }}
                  aria-hidden="true"
                />
              ))}
              {lane.waits.map((wait) => {
                const { left, width } = place(wait, from, end);
                return (
                  <span
                    key={wait.start}
                    className="wait"
                    style={{ left: percent(left), width: percent(width) }}
                    aria-hidden="true"
                  />
                );
              })}
              {lane.attempts.map((attempt) => {
                const key = `${lane.taskId}/${attempt.number}`;
                return (
                  <AttemptBar
                    key={key}
                    nodeId={lane.nodeId}
                    attempt={attempt}
                    from={from}
                    to={end}
                    now={to}
                    open={active === key}
                    onOpen={(open) => {
                      setActive((current) => {
                        if (open) return key;
                        return current === key ? undefined : current;
                      });
                    }}
                  />
                );
              })}
            </div>
          </li>
        ))}
      </ul>
      <div className="axis" aria-hidden="true">
        {marks.map((mark) => (
          <span key={mark} style={{ left: percent((mark / span) * 100) }}>
            {tickLabel(mark)}
          </span>
        ))}
      </div>
    </div>
  );
}

function AttemptBar(props: {
  readonly nodeId: string;
  readonly attempt: Attempt;
  readonly from: number;
  readonly to: number;
  readonly now: number;
  readonly open: boolean;
  readonly onOpen: (open: boolean) => void;
}) {
  const { nodeId, attempt, from, to, now, open, onOpen } = props;
  const { label, tone } = statusOf(attempt.outcome);
  const { left, width } = place({ start: attempt.start, end: attempt.end ?? now }, from, to);
  const took = duration((attempt.end ?? now) - attempt.start);
  return (
    <div className="attempt" style={{ left: percent(left), width: percent(width) }}>
      <button
        type="button"
        className="attempt-target"
        aria-label={`${nodeId}, attempt ${attempt.number}: ${label}, ${took}`}
        data-outcome={attempt.outcome}
        onPointerEnter={() => {
          onOpen(true);
        }}
        onPointerLeave={() => {
          onOpen(false);
        }}
        onFocus={() => {
          onOpen(true);
        }}
        onBlur={() => {
          onOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onOpen(false);
        }}
      >
        <span className={`bar tone-${tone}`}>
          <ToneIcon tone={tone} />
        </span>
      </button>
      {open && (
        <div className={left > 50 ? 'tip tip-left' : 'tip'} aria-hidden="true">
          <strong>{took}</strong>
          <StatusLabel name={attempt.outcome} />
          <span>
            {nodeId}, attempt {attempt.number}
          </span>
          <span>Started after {duration(attempt.start - from)}</span>
          {attempt.workerId !== undefined && <span>Worker {shortId(attempt.workerId)}</span>}
          {attempt.code !== undefined && <span className="code">{attempt.code}</span>}
        </div>
      )}
    </div>
  );
}

/** Everything the bars show, in words and numbers. */
export function AttemptTable({ lanes, from, to }: Omit<TimelineProps, 'tasks' | 'paused'>) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            <th>Task</th>
            <th className="number">Attempt</th>
            <th>Outcome</th>
            <th className="number">Started after</th>
            <th className="number">Took</th>
            <th>Worker</th>
            <th>Code</th>
          </tr>
        </thead>
        <tbody>
          {lanes.flatMap((lane) =>
            lane.attempts.map((attempt) => (
              <tr key={`${lane.taskId}/${attempt.number}`}>
                <td>{lane.nodeId}</td>
                <td className="number">{attempt.number}</td>
                <td>
                  <StatusLabel name={attempt.outcome} />
                </td>
                <td className="number">{duration(attempt.start - from)}</td>
                <td className="number">{duration((attempt.end ?? to) - attempt.start)}</td>
                <td className="code">{attempt.workerId && shortId(attempt.workerId)}</td>
                <td className="code">{attempt.code}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </div>
  );
}
