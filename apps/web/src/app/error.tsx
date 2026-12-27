'use client';

export default function ErrorPage({ retry }: { readonly retry: () => void }) {
  return (
    <main className="narrow">
      <h1>This page stopped working</h1>
      <p>Your runs are not affected.</p>
      <button type="button" onClick={retry}>
        Try again
      </button>
    </main>
  );
}
