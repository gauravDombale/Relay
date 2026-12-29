import { notFound } from 'next/navigation';
import { EditSchedule } from '../../../../../../components/schedule-form.tsx';
import { SignedIn } from '../../../../../../components/session.tsx';
import { isUuid } from '../../../../../../lib/ids.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; scheduleId: string }>;
}

export default async function EditScheduleRoute({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId) || !isUuid(path.scheduleId)) notFound();
  return (
    <SignedIn>
      <EditSchedule {...path} />
    </SignedIn>
  );
}
