# PostgreSQL with pgBackRest, for staging (ADR 0015). The server itself is the official image.
ARG POSTGRES_IMAGE=postgres:18.7-trixie@sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc

# From PostgreSQL's archive, which keeps every version. The checksums are those of its signed index.
FROM scratch AS package-amd64
ADD --checksum=sha256:d970dfff4f7a2860c13e953b3c8f1fd9ae9d486328b980f8389d28f0d2714ef9 \
  https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/pgbackrest/pgbackrest_2.60.2-1.pgdg13%2B1_amd64.deb /pgbackrest.deb
FROM scratch AS package-arm64
ADD --checksum=sha256:241a6df5141c3c521567143321d34dbced69638df6c12faeb998d6591d1c101b \
  https://apt-archive.postgresql.org/pub/repos/apt/pool/main/p/pgbackrest/pgbackrest_2.60.2-1.pgdg13%2B1_arm64.deb /pgbackrest.deb
FROM package-${TARGETARCH} AS package

FROM ${POSTGRES_IMAGE}
# libssh2 is the only other package it needs. It is not used, because the backups stay here.
RUN --mount=from=package,target=/package apt-get update --error-on=any \
  && apt-get install --yes --no-install-recommends \
    /package/pgbackrest.deb libssh2-1t64=1.11.1-1+deb13u2 \
  && rm -rf /var/lib/apt/lists/* /etc/pgbackrest.conf \
  && install --directory --owner postgres --group postgres --mode 700 /var/lib/pgbackrest
COPY pgbackrest.conf /etc/pgbackrest/pgbackrest.conf
COPY check.sql /usr/local/share/relay/check.sql
COPY --chmod=755 relay-backup.sh /usr/local/bin/relay-backup
