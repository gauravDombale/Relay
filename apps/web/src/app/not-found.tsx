import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="narrow">
      <h1>Page not found</h1>
      <Link href="/">Back to your workspaces</Link>
    </main>
  );
}
