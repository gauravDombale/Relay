import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const optimizer = ['../../node_modules/sharp/**/*', '../../node_modules/@img/**/*'];

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: fileURLToPath(new URL('../..', import.meta.url)),
  // The console has no images to optimize, so the optimizer and its LGPL libraries stay out.
  images: { unoptimized: true, maximumDiskCacheSize: 0 },
  outputFileTracingExcludes: { '/*': optimizer, 'next-server': optimizer },
  poweredByHeader: false,
  reactStrictMode: true,
  headers: () =>
    Promise.resolve([
      {
        source: '/:path*',
        headers: [
          { key: 'x-content-type-options', value: 'nosniff' },
          { key: 'referrer-policy', value: 'same-origin' },
          { key: 'cross-origin-opener-policy', value: 'same-origin' },
          { key: 'permissions-policy', value: 'camera=(), geolocation=(), microphone=()' },
        ],
      },
    ]),
};

export default config;
