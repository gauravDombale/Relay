import { notFound } from 'next/navigation';
import { RunPage } from '../../../../../components/run-page.tsx';
import { SignedIn } from '../../../../../components/session.tsx';
import { isUuid } from '../../../../../lib/ids.ts';
import { titleOf } from '../../../../../lib/page-title.ts';

interface RunPageProps {
  readonly params: Promise<{ tenantId: string; runId: string }>;
}

export const generateMetadata = ({ params }: RunPageProps) => titleOf('Run', params, 'runId');

export default async function Page(props: RunPageProps) {
  const { tenantId, runId } = await props.params;
  if (!isUuid(tenantId) || !isUuid(runId)) notFound();
  return (
    <SignedIn>
      <RunPage key={runId} tenantId={tenantId} runId={runId} />
    </SignedIn>
  );
}
