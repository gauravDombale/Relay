#!/usr/bin/env bash
# Local stack: scripts/dev.sh up [--keycloak] [--monitoring] | migrate | down | reset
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
  for name in postgres_superuser relay_migrator relay_api relay_scheduler relay_worker \
    oidc_client keycloak_admin keycloak_demo grafana_admin; do
    local file="infra/.secrets/${name}_password"
    [ -s "$file" ] && continue
    node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))' >"$file"
    chmod 644 "$file"
  done
}

case "${1:-}" in
  up)
    create_secrets
    profiles=()
    for option in "${@:2}"; do
      case "$option" in
        --keycloak)
          profiles+=(auth)
          export OIDC_ISSUER=http://keycloak.localhost:8080/realms/relay
          ;;
        --monitoring)
          profiles+=(monitoring)
          export TRACES_ENDPOINT=http://collector:4318/v1/traces
          ;;
        *)
          echo "unknown option: $option" >&2
          exit 2
          ;;
      esac
    done
    COMPOSE_PROFILES="$(IFS=,; echo "${profiles[*]-}")"
    export COMPOSE_PROFILES
    compose build
    compose up --detach --wait --wait-timeout 120
    echo "Relay API: http://$(compose port api 3000)/health/ready"
    # localhost, not 127.0.0.1: the API accepts changes only from this exact address.
    echo "Relay console: http://localhost:$(compose port web 3000 | sed 's/.*://')"
    if [[ ",$COMPOSE_PROFILES," == *,monitoring,* ]]; then
      echo "Grafana: http://localhost:$(compose port grafana 3000 | sed 's/.*://') (user admin," \
        "password in infra/.secrets/grafana_admin_password)"
      echo "Prometheus: http://localhost:$(compose port prometheus 9090 | sed 's/.*://')/alerts"
    fi
    ;;
  migrate)
    create_secrets
    compose run --rm --build migrate
    ;;
  down)
    # The profiles are named so that their programs stop too, if they were started.
    compose --profile auth --profile monitoring down --remove-orphans
    ;;
  reset)
    if [ "${2:-}" != "--yes" ]; then
      echo "This deletes the local Relay database, metrics and traces. Run: npm run dev:reset -- --yes" >&2
      exit 1
    fi
    compose --profile auth --profile monitoring down --remove-orphans --volumes
    ;;
  *)
    echo "usage: scripts/dev.sh up | migrate | down | reset --yes" >&2
    exit 2
    ;;
esac
