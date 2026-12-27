#!/usr/bin/env bash
# Security scans: scripts/scan.sh secrets | dependencies | sbom | image <name>
set -euo pipefail
cd "$(dirname "$0")/.."
GITLEAKS="ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f"
GRYPE="anchore/grype:v0.124.0@sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77"

case "${1:-}" in
  secrets)
    # Scans the whole Git history, not only the current files.
    docker run --rm --network none -v "$PWD:/repo:ro" "$GITLEAKS" git /repo --redact --no-banner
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
    echo "usage: scripts/scan.sh secrets | dependencies | sbom | image <name>" >&2
    exit 2
    ;;
esac
