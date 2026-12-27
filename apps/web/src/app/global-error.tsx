'use client';

import './globals.css';
import ErrorPage from './error.tsx';

export default function GlobalError({ retry }: { readonly retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Relay</title>
        <ErrorPage retry={retry} />
      </body>
    </html>
  );
}
