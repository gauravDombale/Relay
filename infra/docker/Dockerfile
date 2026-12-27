# One image per process role: build with --build-arg WORKSPACE=apps/api (or scheduler, worker,
# packages/persistence for the migration job).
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

FROM ${NODE_IMAGE} AS runtime
ARG WORKSPACE
ARG ENTRY=main.js
# The runtime needs Node only. Removing npm also removes its bundled dependencies.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn*
WORKDIR /relay
COPY --from=dependencies /relay/node_modules node_modules
COPY --from=build /relay/packages/config/package.json packages/config/package.json
COPY --from=build /relay/packages/config/dist packages/config/dist
COPY --from=build /relay/packages/telemetry/package.json packages/telemetry/package.json
COPY --from=build /relay/packages/telemetry/dist packages/telemetry/dist
COPY --from=build /relay/packages/persistence/package.json packages/persistence/package.json
COPY --from=build /relay/packages/persistence/dist packages/persistence/dist
COPY --from=build /relay/packages/persistence/migrations packages/persistence/migrations
COPY --from=build /relay/${WORKSPACE}/package.json ${WORKSPACE}/package.json
COPY --from=build /relay/${WORKSPACE}/dist ${WORKSPACE}/dist
RUN ln -s "/relay/${WORKSPACE}/dist/${ENTRY}" /relay/entry.js
USER node
ENV HTTP_HOST=0.0.0.0
# NODE_ENV is not set on purpose: every deployment must choose it.
CMD ["node", "--enable-source-maps", "/relay/entry.js"]
