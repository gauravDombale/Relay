#!/usr/bin/env bash
# Security scans: scripts/scan.sh secrets | stack | dependencies | sbom | image <name>
set -euo pipefail
cd "$(dirname "$0")/.."
GITLEAKS="ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f"
GRYPE="anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77"

case "${1:-}" in
  secrets)
    # Scans the whole Git history, not only the current files.
    docker run --rm --network none -v "$PWD:/repo:ro" "$GITLEAKS" git /repo --redact --no-banner
    ;;
  stack)
    # Searches the logs, the settings and the images of the local stack for its own passwords.
    export LC_ALL=C # Bytes, not letters: many times faster.
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    for file in infra/.secrets/*_password; do cat "$file" && echo; done >"$work/patterns"
    grep -qE '^.{16,}$' "$work/patterns" || { echo "no passwords: is the stack set up?" >&2; exit 1; }
    status=0
    # The second argument must be found. Otherwise the wrong thing was searched.
    search() {
      if ! grep -qaF "$2" "$work/found"; then
        echo "FAIL $1: does not contain \"$2\", so it was not searched" && status=1
      elif grep -qaFf "$work/patterns" "$work/found"; then
        echo "FAIL $1: contains a password" && status=1
      else
        echo "ok   $1"
      fi
    }
    stack() { docker compose -f infra/compose.yaml --profile auth --profile monitoring "$@"; }
    stack logs --no-color >"$work/found"
    search "logs of all containers" "service started"
    # shellcheck disable=SC2046
    docker inspect $(stack ps --all --quiet) >"$work/found"
    search "settings of all containers" "DB_PASSWORD_FILE"
    images="$(docker inspect --format '{{.Config.Image}}' $(stack ps --all --quiet) |
      grep '^relay' | sort -u)"
    # Together, because they share most layers. Every layer counts: a later one only hides what an
    # earlier one contains.
    mkdir "$work/images"
    # shellcheck disable=SC2086
    docker save $images | tar -xf - -C "$work/images"
    for image in $images; do docker history --no-trunc "$image"; done >"$work/found"
    find "$work/images" -type f -exec gzip -cdf {} + >>"$work/found"
    search "images: $(echo $images)" "relay_database_connections_max"
    exit "$status"
    ;;
  dependencies)
    npm audit --audit-level=high
    npm audit signatures
    ;;
  sbom)
    mkdir -p artifacts
    npm sbom --omit=dev --sbom-format cyclonedx >artifacts/sbom.cdx.json
    echo "wrote artifacts/sbom.cdx.json"
    ;;
  image)
    # Reads an exported image, so the scanner never needs access to the Docker socket.
    image="${2:?usage: scripts/scan.sh image <name>}"
    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    docker save "$image" -o "$work/image.tar"
    docker run --rm -v "$work:/work:ro" -v relay-grype-cache:/cache -e GRYPE_DB_CACHE_DIR=/cache \
      -v "$PWD/.grype.yaml:/.grype.yaml:ro" "$GRYPE" \
      docker-archive:/work/image.tar --config /.grype.yaml --show-suppressed
    ;;
  *)
    echo "usage: scripts/scan.sh secrets | stack | dependencies | sbom | image <name>" >&2
    exit 2
    ;;
esac
