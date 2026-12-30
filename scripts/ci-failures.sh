#!/usr/bin/env bash
# Runs a test command and, if it fails, shows the failed tests as an annotation of the CI run:
# scripts/ci-failures.sh npm run test:e2e
set -uo pipefail
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
status="${PIPESTATUS[0]}"
if [ "$status" -ne 0 ] && [ "${GITHUB_ACTIONS:-}" = true ]; then
  # The runner ends its output with the failed tests and their errors.
  summary="$(sed -n '/failing tests:/,$p' "$log" | sed $'s/\x1b\\[[0-9;]*m//g' | head -c 3500)"
  summary="${summary:-$(tail -n 20 "$log")}"
  summary="${summary//'%'/%25}"
  summary="${summary//$'\r'/}"
  echo "::error title=Failed tests::${summary//$'\n'/%0A}"
fi
exit "$status"
