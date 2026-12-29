import type { Metadata } from 'next';
import { SignedIn } from '../components/session.tsx';
import { Workspaces } from '../components/workspaces.tsx';

export const metadata: Metadata = { title: 'Workspaces' };

export default function HomePage() {
  return (
    <SignedIn>
      <Workspaces />
    </SignedIn>
  );
}
