import { notFound } from 'next/navigation';
import { AccessPage } from '../../../../components/access-page.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
}

export default async function AccessPageRoute({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <AccessPage {...path} />
    </SignedIn>
  );
}
