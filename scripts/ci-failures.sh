#!/usr/bin/env bash
# Runs a command and, if it fails, shows the failed tests or its last lines as an annotation in CI:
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
  echo "::error title=Failed::${summary//$'\n'/%0A}"
fi
exit "$status"
