#!/usr/bin/env bash
# Creates the Relay roles and database. Runs once, as the superuser, on an empty cluster.
# Used by Compose and by the integration tests, so both exercise the same privileges.
set -euo pipefail

read_secret() {
  local value
  value="$(tr -d '\r\n' <"/run/secrets/$1")"
  [ -n "$value" ] || { echo "secret $1 is empty" >&2; exit 1; }
  printf '%s' "$value"
}

# Passed through the environment so that passwords never appear in process arguments.
MIGRATOR_PASSWORD="$(read_secret relay_migrator_password)"
API_PASSWORD="$(read_secret relay_api_password)"
SCHEDULER_PASSWORD="$(read_secret relay_scheduler_password)"
WORKER_PASSWORD="$(read_secret relay_worker_password)"
export MIGRATOR_PASSWORD API_PASSWORD SCHEDULER_PASSWORD WORKER_PASSWORD

psql --set ON_ERROR_STOP=1 --quiet --username "$POSTGRES_USER" --dbname postgres <<'SQL'
\getenv migrator_password MIGRATOR_PASSWORD
\getenv api_password API_PASSWORD
\getenv scheduler_password SCHEDULER_PASSWORD
\getenv worker_password WORKER_PASSWORD

-- Keep passwords out of the server log if a statement below fails.
SET log_min_error_statement = 'panic';

-- Cannot log in. Will own the engine functions (ADR 0005).
CREATE ROLE relay_engine NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

CREATE ROLE relay_migrator LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  CONNECTION LIMIT 5 PASSWORD :'migrator_password';
CREATE ROLE relay_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  CONNECTION LIMIT 40 PASSWORD :'api_password';
CREATE ROLE relay_scheduler LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  CONNECTION LIMIT 12 PASSWORD :'scheduler_password';
CREATE ROLE relay_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  CONNECTION LIMIT 40 PASSWORD :'worker_password';

-- Lets migrations hand functions to relay_engine.
GRANT relay_engine TO relay_migrator;

CREATE DATABASE relay OWNER relay_migrator;
REVOKE ALL ON DATABASE relay FROM PUBLIC;
GRANT CONNECT ON DATABASE relay TO relay_api, relay_scheduler, relay_worker;

\connect relay
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL
