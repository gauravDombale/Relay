#!/usr/bin/env bash
# Runs the fast checks at the same time and prints output only for failures.
# Usage: scripts/check.sh [npm script ...]
set -uo pipefail
cd "$(dirname "$0")/.."
npx --no-install tsc -b || exit 1
checks=("$@")
[ ${#checks[@]} -eq 0 ] && checks=(format:check lint typecheck test:unit test:contract test:coverage)
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
pids=()
for check in "${checks[@]}"; do
  npm run --silent "$check" >"$out/${check//:/_}" 2>&1 &
  pids+=($!)
done
status=0
for i in "${!checks[@]}"; do
  if wait "${pids[$i]}"; then
    echo "PASS ${checks[$i]} $(grep -E '^(ℹ|#) (tests|pass|fail|skipped) ' "$out/${checks[$i]//:/_}" | sed -E 's/^(ℹ|#) //' | tr '\n' ' ')"
  else
    status=1
    echo "FAIL ${checks[$i]}"
    tail -n 35 "$out/${checks[$i]//:/_}"
  fi
done
exit "$status"
