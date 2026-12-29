import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main id="content" className="narrow" tabIndex={-1}>
      <h1>Page not found</h1>
      <Link href="/">Back to your workspaces</Link>
    </main>
  );
}
