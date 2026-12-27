#!/usr/bin/env bash
# Throwaway Phase 0 measurement: tenant row-lock contention. Not product code.
# Variants run sequentially on purpose; concurrent runs would distort the results.
set -euo pipefail
cd "$(dirname "$0")"
SECONDS_PER_VARIANT="${1:-8}"
IMAGE="postgres:18.7-trixie@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc"
NAME="relay-lock-spike-$$"
trap 'docker stop "$NAME" >/dev/null 2>&1 || true' EXIT

docker run -d --rm --name "$NAME" --network none -m 1500m \
  -e POSTGRES_HOST_AUTH_METHOD=trust "$IMAGE" \
  -c shared_buffers=256MB -c max_wal_size=2GB >/dev/null

ready=0
for _ in $(seq 60); do
  # The image restarts Postgres once after init, so wait for the final server.
  if docker logs "$NAME" 2>&1 | grep -q 'init process complete' &&
     docker exec "$NAME" pg_isready -q -U postgres; then ready=1; break; fi
  sleep 0.5
done
[ "$ready" = 1 ] || { echo "Postgres did not become ready" >&2; exit 1; }

docker cp . "$NAME":/b >/dev/null
docker exec "$NAME" psql -qU postgres -v ON_ERROR_STOP=1 -f /b/setup.sql
docker exec "$NAME" pg_test_fsync -s 1 2>/dev/null | awk '/fdatasync  / && !n++'
for f in [A-F]_*.sql; do
  printf '%-28s ' "${f%.sql}"
  docker exec "$NAME" pgbench -U postgres -n -c 20 -j 4 -T "$SECONDS_PER_VARIANT" -f "/b/$f" postgres 2>&1 |
    awk '/^tps/{t=$3}/latency average/{l=$4}/number of failed/{x=$5}END{printf "tps=%s avg_ms=%s failed=%s\n",t,l,x}'
done
