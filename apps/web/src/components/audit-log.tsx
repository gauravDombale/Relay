'use client';

import Link from 'next/link';
import { useCallback } from 'react';
import { answer, api } from '../api/client.ts';
import {
  describeAction,
  describeActor,
  describeDetails,
  describeResource,
  resourcePath,
} from '../lib/audit.ts';
import { isUuid } from '../lib/ids.ts';
import { canOperate } from '../lib/roles.ts';
import { Notice } from './notice.tsx';
import { useRole } from './session.tsx';
import { Time } from './time.tsx';
import { useLoaded } from './use-loaded.ts';

interface AuditLogProps {
  readonly tenantId: string;
  readonly cursor: string | undefined;
}

export function AuditLog(props: AuditLogProps) {
  const role = useRole(props.tenantId);
  return (
    <>
      <h1>Audit log</h1>
      {/* Without any role, the API answers that there is nothing to see. */}
      {role === undefined || canOperate(role) ? (
        <Entries {...props} />
      ) : (
        <p>Only admins and owners of this workspace can read its audit log.</p>
      )}
    </>
  );
}

function Entries({ tenantId, cursor }: AuditLogProps) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const query = { limit: '50', ...(cursor !== undefined && { cursor }) };
      const params = { path: { tenantId }, query };
      const request = api.GET('/api/v1/tenants/{tenantId}/audit-events', { params, signal });
      return (await answer(request)).data;
    },
    [tenantId, cursor],
  );
  const { data: page, error, reload } = useLoaded(load);
  const base = `/t/${tenantId}/audit`;
  return (
    <>
      <p className="muted">
        Changes to this workspace, and requests that were refused because of a role.
      </p>
      <Notice error={error} stale={page !== undefined} />
      <p className="actions">
        <button type="button" onClick={reload}>
          Refresh
        </button>
      </p>
      {page === undefined && error === undefined && <p className="muted">Loading</p>}
      {page?.items.length === 0 && <p>No entries here.</p>}
      {page !== undefined && page.items.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Who</th>
                <th>What</th>
                <th>Subject</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((entry) => {
                const { id, at, action, outcome, resourceType, resourceId, details } = entry;
                const subject = resourcePath(resourceType, resourceId);
                // Enough to tell two apart. The full ID is in the title and in the link.
                const long = resourceId !== null && isUuid(resourceId);
                const shown = long ? resourceId.slice(-8) : resourceId;
                return (
                  <tr key={id}>
                    <td>
                      <Time at={at} />
                    </td>
                    <td title={entry.actorId ?? undefined}>{describeActor(entry)}</td>
                    <td title={action}>
                      {describeAction(action)}
                      {outcome !== 'ALLOWED' && <strong> · refused</strong>}
                    </td>
                    <td>
                      {describeResource(resourceType)}{' '}
                      <span className="code" title={resourceId ?? undefined}>
                        {subject === undefined ? (
                          shown
                        ) : (
                          <Link href={`/t/${tenantId}/${subject}`} prefetch={false}>
                            {shown}
                          </Link>
                        )}
                      </span>
                    </td>
                    <td className="details">{describeDetails(details)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <nav className="pages" aria-label="Pages">
        {cursor !== undefined && <Link href={base}>Newest entries</Link>}
        {typeof page?.nextCursor === 'string' && (
          <Link href={`${base}?cursor=${encodeURIComponent(page.nextCursor)}`} prefetch={false}>
            Older entries
          </Link>
        )}
      </nav>
    </>
  );
}
