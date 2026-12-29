import { notFound } from 'next/navigation';
import { StartRun } from '../../../../../../components/start-run.tsx';
import { SignedIn } from '../../../../../../components/session.tsx';
import { isUuid, readVersion } from '../../../../../../lib/ids.ts';
import { titleOf } from '../../../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; workflowId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) =>
  titleOf('Start workflow', params, 'workflowId');

export default async function StartPage({ params, searchParams }: PageProps) {
  const path = await params;
  const { version } = await searchParams;
  if (!isUuid(path.tenantId) || !isUuid(path.workflowId)) notFound();
  return (
    <SignedIn>
      <StartRun {...path} version={readVersion(version)} />
    </SignedIn>
  );
}
