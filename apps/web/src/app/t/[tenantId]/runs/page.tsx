import { notFound } from 'next/navigation';
import { RunsOverview } from '../../../../components/run-list.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';
import { readSearch } from '../../../../lib/run-search.ts';

interface RunsPageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: RunsPageProps) => titleOf('Runs', params);

export default async function RunsPage(props: RunsPageProps) {
  const { tenantId } = await props.params;
  const query = await props.searchParams;
  const { cursor } = query;
  if (!isUuid(tenantId)) notFound();
  return (
    <SignedIn>
      <RunsOverview
        tenantId={tenantId}
        search={readSearch(query)}
        cursor={typeof cursor === 'string' ? cursor : undefined}
      />
    </SignedIn>
  );
}
