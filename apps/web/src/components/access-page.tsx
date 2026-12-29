'use client';

import { canManage } from '../lib/roles.ts';
import { Members } from './members.tsx';
import { useRole } from './session.tsx';
import { Tokens } from './tokens.tsx';

export function AccessPage({ tenantId }: { readonly tenantId: string }) {
  const role = useRole(tenantId);
  return (
    <>
      <h1>Access</h1>
      {/* Without any role, the API answers that there is nothing to see. */}
      {role === undefined || canManage(role) ? (
        <>
          <Members tenantId={tenantId} />
          {role !== undefined && <Tokens tenantId={tenantId} />}
        </>
      ) : (
        <p>Only owners of this workspace can see its members and API tokens.</p>
      )}
    </>
  );
}
