import { notFound } from 'next/navigation';
import { WorkersPage } from '../../../../components/workers-page.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('Workers', params);

export default async function WorkersPageRoute({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <WorkersPage {...path} />
    </SignedIn>
  );
}
