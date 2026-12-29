import { notFound } from 'next/navigation';
import { ScheduleList } from '../../../../components/schedule-list.tsx';
import { SignedIn } from '../../../../components/session.tsx';
import { isUuid } from '../../../../lib/ids.ts';
import { titleOf } from '../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('Schedules', params);

export default async function ScheduleListRoute({ params, searchParams }: PageProps) {
  const path = await params;
  const { cursor } = await searchParams;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <ScheduleList {...path} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
