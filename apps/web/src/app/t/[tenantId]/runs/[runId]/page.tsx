import { notFound } from 'next/navigation';
import { RunPage } from '../../../../../components/run-page.tsx';
import { SignedIn } from '../../../../../components/session.tsx';
import { isUuid } from '../../../../../lib/ids.ts';

interface RunPageProps {
  readonly params: Promise<{ tenantId: string; runId: string }>;
}

export default async function Page(props: RunPageProps) {
  const { tenantId, runId } = await props.params;
  if (!isUuid(tenantId) || !isUuid(runId)) notFound();
  return (
    <SignedIn>
      <RunPage key={runId} tenantId={tenantId} runId={runId} />
    </SignedIn>
  );
}
