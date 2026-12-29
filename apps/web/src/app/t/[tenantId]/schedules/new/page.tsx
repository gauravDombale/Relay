import { notFound } from 'next/navigation';
import { NewSchedule } from '../../../../../components/schedule-form.tsx';
import { SignedIn } from '../../../../../components/session.tsx';
import { isUuid } from '../../../../../lib/ids.ts';
import { titleOf } from '../../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const generateMetadata = ({ params }: PageProps) => titleOf('New schedule', params);

export default async function NewScheduleRoute({ params, searchParams }: PageProps) {
  const path = await params;
  const { workflow } = await searchParams;
  if (!isUuid(path.tenantId)) notFound();
  return (
    <SignedIn>
      <NewSchedule
        {...path}
        workflowId={typeof workflow === 'string' && isUuid(workflow) ? workflow : undefined}
      />
    </SignedIn>
  );
}
