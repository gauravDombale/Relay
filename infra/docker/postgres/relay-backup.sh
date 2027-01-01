#!/usr/bin/env bash
# Backups of the database (ADR 0015): relay-backup run | now | check | restore [option ...]
set -euo pipefail
shopt -s inherit_errexit # Otherwise $(...) goes on after an error.
export PGDATABASE=relay PGUSER=postgres
backup_hours=24
check_minutes=60
WORK="$(mktemp -d)"
export WORK
trap 'rm -rf "$WORK"' EXIT

sql() { psql --no-psqlrc --quiet --tuples-only --no-align --set ON_ERROR_STOP=1 "$@"; }
say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
info() { pgbackrest --stanza=relay info --output=json >"$WORK/info"; }

# Seconds since 1970 of the newest backup without an error, or nothing.
newest() {
  info
  sql <<'SQL'
\set info `cat "$WORK/info"`
SELECT max((b #>> '{timestamp,stop}')::bigint) FROM jsonb_array_elements(:'info'::jsonb) s
CROSS JOIN jsonb_array_elements(s -> 'backup') b WHERE NOT (b ->> 'error')::boolean;
SQL
}

backup() {
  # Does nothing if the storage is already set up for this database.
  pgbackrest --stanza=relay stanza-create
  pgbackrest --stanza=relay backup --type=full
  say "backup made"
}

# Ends with 1 if something cannot be restored, and with another code if it could not find out.
check() {
  info
  pgbackrest --stanza=relay verify --output=text --verbose >"$WORK/report"
  pgbackrest --stanza=relay repo-ls --recurse archive/relay >"$WORK/files"
  local problems newest
  problems="$(sql --file /usr/local/share/relay/check.sql)"
  newest="$(newest)"
  if [ "${RECORD:-yes}" = yes ]; then
    sql --set newest="$newest" --set damaged="$([ -n "$problems" ] && echo true || echo false)" <<'SQL'
INSERT INTO relay.backup_state AS b (last_backup_at, checked_at, damaged)
VALUES (to_timestamp(nullif(:'newest', '')::bigint), clock_timestamp(), :'damaged')
ON CONFLICT (id) DO UPDATE SET last_backup_at = EXCLUDED.last_backup_at,
  checked_at = EXCLUDED.checked_at, damaged = EXCLUDED.damaged;
SQL
  fi
  if [ -n "$problems" ]; then
    say "DAMAGED:"
    printf '%s\n' "$problems"
    return 1
  elif [ -z "$newest" ]; then
    say "there is no backup"
    return 1
  fi
  say "checked: every backup and every file of the log can be read. The newest backup is from $(date -u -d "@$newest" +%FT%TZ)"
}

# One at a time, also if a person asks for a backup while the daily one runs.
alone() {
  exec 9>/tmp/relay-backup.lock
  flock 9
}

due() { [ -z "$1" ] || [ $(($(date +%s) - $1)) -ge "$2" ]; }

# What is due now. Fails until the database answers and has its tables.
round() {
  local last checked
  checked="$(sql --command 'SELECT floor(extract(epoch FROM max(checked_at))) FROM relay.backup_state')"
  last="$(newest)"
  if due "$last" $((backup_hours * 3600)); then
    backup
    check
  elif due "$checked" $((check_minutes * 60)); then
    check
  fi
}

run() {
  trap 'exit 0' TERM INT
  while true; do
    # A program of its own, so that the first error ends the round, but not this loop.
    "$0" round || say "this round failed with code $?; trying again in a minute"
    sleep 60 &
    wait $!
  done
}

restore() {
  if [ -n "$(ls -A "$PGDATA" 2>/dev/null)" ]; then
    echo "There is already a database here. A restore only writes into an empty place." >&2
    exit 3
  fi
  mkdir -p "$PGDATA"
  chmod 700 "$PGDATA"
  pgbackrest --stanza=relay --log-level-console=info restore "$@"
}

case "${1:-}" in
  run) run ;;
  # Not joined with `&&`, because Bash then goes on after an error inside of them.
  round)
    alone
    round
    ;;
  now)
    alone
    backup
    check
    ;;
  check)
    alone
    check
    ;;
  restore) shift && restore "$@" ;;
  *)
    echo "usage: relay-backup run | now | check | restore [option ...]" >&2
    exit 2
    ;;
esac
