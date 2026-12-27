'use client';

import Link from 'next/link';
import { useSession } from './session.tsx';

export function Workspaces() {
  const { tenants } = useSession();
  return (
    <>
      <h1>Workspaces</h1>
      {tenants.length === 0 && <p>You are not a member of any workspace yet.</p>}
      <ul className="cards">
        {tenants.map(({ id, name, role }) => (
          <li key={id}>
            <Link href={`/t/${id}/runs`}>{name}</Link>
            <span className="muted">{role}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
