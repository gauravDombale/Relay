#!/usr/bin/env bash
# Builds the console into .next/standalone, with everything its server needs to run.
set -euo pipefail
cd "$(dirname "$0")/.."
export NEXT_TELEMETRY_DISABLED=1
rm -rf .next/standalone
npx --no-install next build
# Next leaves these for a CDN to serve. Relay's console serves them itself.
cp -R .next/static .next/standalone/apps/web/.next/static
