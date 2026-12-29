import { notFound } from 'next/navigation';
import { LimitsPage } from '../../../../components/limits-page.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('Limits', params);

export default async function LimitsPageRoute({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <LimitsPage {...path} />
    </SignedIn>
  );
}
