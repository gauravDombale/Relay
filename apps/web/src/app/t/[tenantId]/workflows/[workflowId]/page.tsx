import { notFound } from 'next/navigation';
import { WorkflowPage } from '../../../../../components/workflow-page.tsx';
import { SignedIn } from '../../../../../components/session.tsx';
import { isUuid, readVersion } from '../../../../../lib/ids.ts';
import { titleOf } from '../../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; workflowId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) =>
  titleOf('Workflow', params, 'workflowId');

export default async function OneWorkflowPage({ params, searchParams }: PageProps) {
  const path = await params;
  const { version, cursor } = await searchParams;
  if (!isUuid(path.tenantId) || !isUuid(path.workflowId)) notFound();
  return (
    <SignedIn>
      <WorkflowPage
        {...path}
        version={readVersion(version)}
        cursor={typeof cursor === 'string' ? cursor : undefined}
      />
    </SignedIn>
  );
}
