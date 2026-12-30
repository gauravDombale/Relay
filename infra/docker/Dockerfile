# One image per process role: build with --build-arg WORKSPACE=apps/api (or scheduler, worker,
# packages/persistence for the migration job).
ARG RUNTIME_IMAGE=gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

FROM ${NODE_IMAGE} AS build
WORKDIR /relay
COPY package.json package-lock.json .npmrc tsconfig.base.json tsconfig.json ./
COPY packages packages
COPY apps apps
RUN npm ci --no-audit --no-fund && npx --no-install tsc -b

FROM ${NODE_IMAGE} AS dependencies
ARG WORKSPACE
WORKDIR /relay
COPY package.json package-lock.json .npmrc ./
COPY packages packages
COPY apps apps
RUN npm ci --omit=dev --no-audit --no-fund --workspace "${WORKSPACE}"

FROM ${NODE_IMAGE} AS assemble
ARG WORKSPACE
ARG ENTRY=main.js
WORKDIR /out/relay
# Node needs libatomic, which the minimal base does not include.
RUN mkdir -p /out/usr/lib /out/usr/local/bin \
  && cp /usr/local/bin/node /out/usr/local/bin/node \
  && cp -L "$(ldd /usr/local/bin/node | awk '/libatomic/ { print $3 }')" /out/usr/lib/libatomic.so.1 \
  && ln -s "/relay/${WORKSPACE}/dist/${ENTRY}" entry.js
COPY --from=dependencies /relay/node_modules node_modules
COPY --from=build /relay/packages/persistence/migrations packages/persistence/migrations
# Compiled packages only: no sources, and no test support.
RUN --mount=type=bind,from=build,source=/relay/packages,target=/built \
  for name in domain contracts task-sdk application config telemetry persistence; do \
    mkdir -p "packages/$name" && cp -r "/built/$name/package.json" "/built/$name/dist" "packages/$name/" || exit 1; \
  done
COPY --from=build /relay/${WORKSPACE}/package.json ${WORKSPACE}/package.json
COPY --from=build /relay/${WORKSPACE}/dist ${WORKSPACE}/dist
# The passwordless development login is left out unless a build asks for it.
ARG INCLUDE_DEV_LOGIN=no
RUN [ "$INCLUDE_DEV_LOGIN" = yes ] || rm -f ${WORKSPACE}/dist/auth/dev-login.*

# Minimal Debian 13: no shell, package manager or other tools. See ADR 0008.
FROM ${RUNTIME_IMAGE} AS runtime
COPY --from=assemble /out/ /
WORKDIR /relay
USER nonroot
ENV HTTP_HOST=0.0.0.0
# NODE_ENV is not set on purpose: every deployment must choose it.
# Last, so that a new version does not build everything again.
ARG RELAY_VERSION=development
ENV RELAY_VERSION=${RELAY_VERSION}
ENTRYPOINT ["/usr/local/bin/node", "--enable-source-maps", "/relay/entry.js"]
