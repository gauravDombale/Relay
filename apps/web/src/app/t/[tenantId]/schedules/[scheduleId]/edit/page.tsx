import { notFound } from 'next/navigation';
import { EditSchedule } from '../../../../../../components/schedule-form.tsx';
import { SignedIn } from '../../../../../../components/session.tsx';
import { isUuid } from '../../../../../../lib/ids.ts';
import { titleOf } from '../../../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; scheduleId: string }>;
}

export const generateMetadata = ({ params }: PageProps) =>
  titleOf('Change schedule', params, 'scheduleId');

export default async function EditScheduleRoute({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId) || !isUuid(path.scheduleId)) notFound();
  return (
    <SignedIn>
      <EditSchedule {...path} />
    </SignedIn>
  );
}
