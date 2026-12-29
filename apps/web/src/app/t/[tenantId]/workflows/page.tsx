import { notFound } from 'next/navigation';
import { WorkflowList } from '../../../../components/workflow-list.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('Workflows', params);

export default async function WorkflowsPage({ params, searchParams }: PageProps) {
  const { tenantId } = await params;
  const { cursor } = await searchParams;
  if (!isUuid(tenantId)) notFound();
  return (
    <SignedIn>
      <WorkflowList tenantId={tenantId} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
