#!/usr/bin/env bash
# Makes the database accept only encrypted connections. Runs once, after 10-roles.sh.
# The key is created here and never leaves this container.
set -euo pipefail
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 730 \
  -subj "/CN=postgres" -addext "subjectAltName=DNS:postgres" -addext "basicConstraints=critical,CA:FALSE" \
  -keyout "$PGDATA/server.key" -out "$PGDATA/server.crt" 2>/dev/null
chmod 600 "$PGDATA/server.key"

# `local` is the socket. Only this container and the backup program have it, and it gives full rights.
cat >"$PGDATA/pg_hba.conf" <<'RULES'
local   all all           trust
hostssl all all all       scram-sha-256
RULES
# Read at the next start, which follows directly.
psql --set ON_ERROR_STOP=1 --quiet --username "$POSTGRES_USER" --dbname postgres \
  --command "ALTER SYSTEM SET ssl = 'on'" --command "ALTER SYSTEM SET ssl_min_protocol_version = 'TLSv1.3'"
