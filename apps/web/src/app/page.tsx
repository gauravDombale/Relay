import { SignedIn } from '../components/session.tsx';
import { Workspaces } from '../components/workspaces.tsx';

export default function HomePage() {
  return (
    <SignedIn>
      <Workspaces />
    </SignedIn>
  );
}
