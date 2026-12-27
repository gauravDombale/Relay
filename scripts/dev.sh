#!/usr/bin/env bash
# Local stack: scripts/dev.sh up | migrate | down | reset
set -euo pipefail
cd "$(dirname "$0")/.."

compose() {
  local env=()
  [ -f .env ] && env=(--env-file .env)
  docker compose ${env[@]+"${env[@]}"} -f infra/compose.yaml "$@"
}

create_secrets() {
  # The directory is private to you. The files are readable inside it, because on Linux the
  # containers run as a different user.
  mkdir -p infra/.secrets
  chmod 700 infra/.secrets
  local name
  for name in postgres_superuser relay_migrator relay_api relay_scheduler relay_worker; do
    local file="infra/.secrets/${name}_password"
    [ -s "$file" ] && continue
    node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))' >"$file"
    chmod 644 "$file"
  done
}

case "${1:-}" in
  up)
    create_secrets
    compose build
    compose up --detach --wait --wait-timeout 120
    echo "Relay API: http://$(compose port api 3000)/health/ready"
    ;;
  migrate)
    create_secrets
    compose run --rm --build migrate
    ;;
  down)
    compose down --remove-orphans
    ;;
  reset)
    if [ "${2:-}" != "--yes" ]; then
      echo "This deletes the local Relay database. Run: npm run dev:reset -- --yes" >&2
      exit 1
    fi
    compose down --remove-orphans --volumes
    ;;
  *)
    echo "usage: scripts/dev.sh up | migrate | down | reset --yes" >&2
    exit 2
    ;;
esac
