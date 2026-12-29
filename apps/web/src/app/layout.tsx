import type { Metadata } from 'next';
import { connection } from 'next/server';
import type { ReactNode } from 'react';
import { announcerId } from '../lib/say.ts';
import './globals.css';

export const metadata: Metadata = {
  title: { template: '%s · Relay', default: 'Relay' },
  robots: { index: false, follow: false },
};

export default async function RootLayout({ children }: { readonly children: ReactNode }) {
  // Every page is rendered per request. A page built in advance could not carry a fresh nonce.
  await connection();
  return (
    <html lang="en">
      <body>
        <a className="skip" href="#content">
          Skip to the content
        </a>
        {children}
        <div id={announcerId} className="only-read" role="status" />
      </body>
    </html>
  );
}
