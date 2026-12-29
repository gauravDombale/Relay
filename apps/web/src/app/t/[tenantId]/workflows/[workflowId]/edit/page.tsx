import { notFound } from 'next/navigation';
import { EditorPage } from '../../../../../../components/editor.tsx';
import { SignedIn } from '../../../../../../components/session.tsx';
import { isUuid } from '../../../../../../lib/ids.ts';
import { titleOf } from '../../../../../../lib/page-title.ts';

interface PageProps {
  readonly params: Promise<{ tenantId: string; workflowId: string }>;
}

export const generateMetadata = ({ params }: PageProps) =>
  titleOf('Edit workflow', params, 'workflowId');

export default async function EditPage({ params }: PageProps) {
  const path = await params;
  if (!isUuid(path.tenantId) || !isUuid(path.workflowId)) notFound();
  return (
    <SignedIn>
      <EditorPage {...path} />
    </SignedIn>
  );
}
