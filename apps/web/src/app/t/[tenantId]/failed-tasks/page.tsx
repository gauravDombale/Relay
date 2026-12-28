import { notFound } from 'next/navigation';
import { FailedTasks } from '../../../../components/failed-tasks.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';

interface FailedTasksPageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function FailedTasksPage(props: FailedTasksPageProps) {
  const { tenantId } = await props.params;
  const { cursor } = await props.searchParams;
  if (!isUuid(tenantId)) notFound();
  return (
    <SignedIn>
      <FailedTasks tenantId={tenantId} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
