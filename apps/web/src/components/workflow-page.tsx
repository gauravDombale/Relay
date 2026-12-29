'use client';

import Link from 'next/link';
import { useCallback, useMemo } from 'react';
import { readTasks } from '../lib/definition.ts';
import { duration } from '../lib/format.ts';
import { writeJson } from '../lib/json.ts';
import { canOperate, canWrite } from '../lib/roles.ts';
import { listVersions, loadVersion } from '../lib/workflows.ts';
import { Graph } from './graph.tsx';
import { Notice } from './notice.tsx';
import { useRole } from './session.tsx';
import { Time } from './time.tsx';
import { useLoaded } from './use-loaded.ts';

interface WorkflowPageProps {
  readonly tenantId: string;
  readonly workflowId: string;
  /** The latest if not given. */
  readonly version: number | undefined;
  readonly cursor: string | undefined;
}

type Loaded = Awaited<ReturnType<typeof loadVersion>>;

export function WorkflowPage(props: WorkflowPageProps) {
  const { tenantId, workflowId, version, cursor } = props;
  const load = useCallback(
    (signal: AbortSignal) => loadVersion({ tenantId, workflowId }, version, signal),
    [tenantId, workflowId, version],
  );
  const { data, error } = useLoaded(load);
  const role = useRole(tenantId);
  const mayWrite = canWrite(role);
  const base = `/t/${tenantId}/workflows/${workflowId}`;
  const shown = data?.shown;
  return (
    <>
      <h1>
        {data?.workflow.name ?? 'Workflow'}{' '}
        {shown && <span className="muted">v{shown.version}</span>}
      </h1>
      <Notice error={error} stale={data !== undefined} />
      {data === undefined && error === undefined && <p className="muted">Loading</p>}
      {data !== undefined && (
        <>
          {mayWrite && (
            <p className="actions">
              {shown && (
                <Link className="button" href={`${base}/start?version=${shown.version}`}>
                  Start a run
                </Link>
              )}
              <Link className="button" href={`${base}/edit`}>
                Edit the draft
              </Link>
              {shown && canOperate(role) && (
                <Link
                  className="button"
                  href={`/t/${tenantId}/schedules/new?workflow=${workflowId}`}
                >
                  Schedule it
                </Link>
              )}
            </p>
          )}
          <p>
            <Link href={`/t/${tenantId}/runs?workflow=${workflowId}`}>Runs of this workflow</Link>
          </p>
          {shown ? <Version shown={shown} /> : <p>This workflow is not published yet.</p>}
          <Versions
            path={{ tenantId, workflowId }}
            base={base}
            cursor={cursor}
            shown={shown?.version}
          />
        </>
      )}
    </>
  );
}

function Version({ shown }: { readonly shown: NonNullable<Loaded['shown']> }) {
  const { definition, publishedAt, contentHash } = shown;
  const tasks = useMemo(() => readTasks(definition) ?? [], [definition]);
  const { runTimeoutMs, maxActiveTasks } = definition;
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Published</dt>
          <dd>
            <Time at={publishedAt} />
          </dd>
        </div>
        {typeof runTimeoutMs === 'number' && (
          <div>
            <dt>Time limit of a run</dt>
            <dd>{duration(runTimeoutMs)}</dd>
          </div>
        )}
        {typeof maxActiveTasks === 'number' && (
          <div>
            <dt>Tasks at the same time</dt>
            <dd>at most {maxActiveTasks}</dd>
          </div>
        )}
        <div>
          <dt>Content hash</dt>
          <dd className="code" title={contentHash}>
            {contentHash.slice(0, 12)}
          </dd>
        </div>
      </dl>
      <section aria-labelledby="graph">
        <h2 id="graph">Graph</h2>
        <Graph tasks={tasks}>
          {({ id, type }) => (
            <>
              <strong title={id}>{id}</strong>
              <span className="muted">{type}</span>
            </>
          )}
        </Graph>
      </section>
      <section aria-labelledby="tasks">
        <h2 id="tasks">Tasks</h2>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Task</th>
                <th>Type</th>
                <th>Runs after</th>
                <th className="number">Time limit</th>
                <th className="number">Attempts</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map(({ id, type, handlerVersion, dependsOn, timeoutMs, retry }) => (
                <tr key={id}>
                  <td>{id}</td>
                  <td>
                    {type} <span className="muted">v{handlerVersion}</span>
                  </td>
                  <td>{dependsOn.join(', ')}</td>
                  <td className="number">{typeof timeoutMs === 'number' && duration(timeoutMs)}</td>
                  <td className="number">
                    {typeof retry['maxAttempts'] === 'number' && `up to ${retry['maxAttempts']}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <details>
          <summary>Definition as JSON</summary>
          <pre className="scroll code">{writeJson(definition)}</pre>
        </details>
      </section>
    </>
  );
}

function Versions(props: {
  readonly path: { readonly tenantId: string; readonly workflowId: string };
  readonly base: string;
  readonly cursor: string | undefined;
  readonly shown: number | undefined;
}) {
  const { base, cursor, shown } = props;
  const { tenantId, workflowId } = props.path;
  const load = useCallback(
    (signal: AbortSignal) => listVersions({ tenantId, workflowId }, cursor, signal),
    [tenantId, workflowId, cursor],
  );
  const { data: page, error } = useLoaded(load);
  const own = shown === undefined ? '' : `version=${shown}&`;
  return (
    <section aria-labelledby="versions">
      <h2 id="versions">Versions</h2>
      <p className="muted">
        A published version never changes. Runs keep the version they started with.
      </p>
      <Notice error={error} stale={page !== undefined} />
      {page?.items.length === 0 && <p>No versions here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Published</th>
                <th>Content hash</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map(({ version, publishedAt, contentHash }) => (
                <tr key={version}>
                  <td>
                    {version === shown ? (
                      <strong>v{version}, shown above</strong>
                    ) : (
                      <Link href={`${base}?version=${version}`} prefetch={false}>
                        v{version}
                      </Link>
                    )}
                  </td>
                  <td>
                    <Time at={publishedAt} />
                  </td>
                  <td className="code" title={contentHash}>
                    {contentHash.slice(0, 12)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages of versions">
        {cursor !== undefined && <Link href={base}>Newest versions</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link
            href={`${base}?${own}cursor=${encodeURIComponent(page.nextCursor)}`}
            prefetch={false}
          >
            Older versions
          </Link>
        )}
      </nav>
    </section>
  );
}
