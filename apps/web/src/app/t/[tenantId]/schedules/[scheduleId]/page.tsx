import { notFound } from 'next/navigation';
import { SchedulePage } from '../../../../../components/schedule-page.tsx';
import { SignedIn } from '../../../../../components/session.tsx';
import { isUuid } from '../../../../../lib/ids.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; scheduleId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SchedulePageRoute({ params, searchParams }: PageProps) {
  const path = await params;
  const { cursor } = await searchParams;
  if (!isUuid(path.tenantId) || !isUuid(path.scheduleId)) notFound();
  return (
    <SignedIn>
      <SchedulePage {...path} cursor={typeof cursor === 'string' ? cursor : undefined} />
    </SignedIn>
  );
}
