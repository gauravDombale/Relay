import { notFound } from 'next/navigation';
import { AuditLog } from '../../../../components/audit-log.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('Audit log', params);

export default async function AuditLogRoute({ params, searchParams }: PageProps) {
  const path = await params;
  const { cursor } = await searchParams;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <AuditLog {...path} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
