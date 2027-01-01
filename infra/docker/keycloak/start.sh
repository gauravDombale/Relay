#!/bin/bash
# Keycloak reads these settings only from the environment, so the mounted secrets are copied there.
set -euo pipefail
KC_BOOTSTRAP_ADMIN_PASSWORD="$(cat /run/secrets/keycloak_admin_password)"
OIDC_CLIENT_SECRET="$(cat /run/secrets/oidc_client_password)"
DEMO_PASSWORD="$(cat /run/secrets/keycloak_demo_password)"
export KC_BOOTSTRAP_ADMIN_PASSWORD OIDC_CLIENT_SECRET DEMO_PASSWORD
exec /opt/keycloak/bin/kc.sh "${1:-start-dev}" --import-realm
