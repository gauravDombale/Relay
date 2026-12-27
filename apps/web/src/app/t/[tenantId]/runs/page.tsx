import { notFound } from 'next/navigation';
import { RunList } from '../../../../components/run-list.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';

interface RunsPageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function RunsPage(props: RunsPageProps) {
  const { tenantId } = await props.params;
  const { cursor } = await props.searchParams;
  if (!isUuid(tenantId)) notFound();
  return (
    <SignedIn>
      <RunList tenantId={tenantId} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
