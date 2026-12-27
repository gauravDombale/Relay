#!/usr/bin/env bash
# Domain branch coverage, at least 85% (docs/specification.md section 9).
set -euo pipefail
cd "$(dirname "$0")/.."
npx --no-install tsc -b
report="$(mktemp)"
trap 'rm -f "$report"' EXIT
node --test --experimental-test-coverage --test-coverage-include='packages/domain/dist/**/*.js' \
  --test-coverage-branches=85 tests/unit/domain/*.test.ts >"$report" 2>&1 || { cat "$report"; exit 1; }
sed -n '/start of coverage/,/end of coverage/p' "$report"
# An include pattern that matches nothing reports 100%, so make sure files were measured.
grep -q 'compiler\.js' "$report" || { echo "coverage measured no files" >&2; exit 1; }
