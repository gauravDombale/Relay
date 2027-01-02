# Dependency ledger

Verified: **2026-12-27** · Next support review: 2027-01-27 · Advisories: weekly

Status: **approved pins.** Packages are added to the lockfile in the phase that first uses them.

## Platform

| Component | Pin | Support ends | Start upgrade by | Source |
|---|---|---|---|---|
| Node.js (LTS "Lithium") | 26.15.1 | 2029-04-30; maintenance from 2027-10-20 | 2029-01-30 | [Release schedule](https://github.com/nodejs/Release#release-schedule) |
| npm | 11.21.3, bundled with Node 26.15.1 | With Node | With Node | [Node index](https://nodejs.org/dist/index.json) |
| PostgreSQL | 18.7 | 2030-11-14 | 2030-08-16 | [Versioning policy](https://www.postgresql.org/support/versioning/) |
| Prometheus LTS | 3.13.7 | 2027-07-31 | 2027-05-02 | [Release cycle](https://prometheus.io/docs/introduction/release-cycle/) |
| Grafana | 13.4.1 | 2027-09-08 (9 months per minor release; 15 if it is the last 13.x) | 2027-06-10 | [Upgrade guidance](https://grafana.com/docs/grafana/latest/upgrade-guide/when-to-upgrade/) |
| Tempo | 3.1.2 | Rolling | Monthly review | [Releases](https://github.com/grafana/tempo/releases) |
| OpenTelemetry Collector | 0.167.0 | Rolling, pre-1.0 | Monthly review | [Releases](https://github.com/open-telemetry/opentelemetry-collector-releases/releases) |
| Caddy (staging), built with Go 1.27.5 | 2.11.9 | Rolling | Monthly review, and with every Go security release | [Releases](https://github.com/caddyserver/caddy/releases), [ADR 0013](adr/0013-https-proxy.md) |
| pgBackRest (staging) | 2.60.2 | Rolling; its future is less certain | Monthly review | [Releases](https://github.com/pgbackrest/pgbackrest/releases), [ADR 0015](adr/0015-backups-with-pgbackrest.md) |
| Keycloak (local only) | 26.8.4 | Until the next release line | Monthly review | [endoflife.date](https://endoflife.date/keycloak) |
| k6 | 2.4.0 | Rolling | Monthly review | [Releases](https://github.com/grafana/k6/releases) |
| Ubuntu LTS (host) | 24.04.5 | 2029-05-31 | 2029-03-02 | [Release cycle](https://ubuntu.com/about/release-cycle) |
| Docker Engine / Compose | 29.10.2 / 5.8.1 | Rolling | Monthly review | [Install docs](https://docs.docker.com/engine/install/) |

On 2026-12-27 the Node, PostgreSQL, Prometheus, Next.js and Ubuntu entries, and Grafana's support rule, were confirmed on the vendors' own pages. The Keycloak entry comes from endoflife.date.

### Image digests

| Image | Digest |
|---|---|
| `node:26.15.1-trixie-slim` | `sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e` |
| `gcr.io/distroless/cc-debian13:nonroot` (runtime base) | `sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd` |
| `ghcr.io/gitleaks/gitleaks:v8.30.1` (scanner) | `sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f` |
| `anchore/grype:v0.124.0` (scanner) | `sha256:4a04a5aa499cf7b31034a7a64adc098d642ab35b76535db878503dfacf8e9a77` |
| `postgres:18.7-trixie` | `sha256:6ffe8a1f493d046f17c6ba72238347d9b9c63bf90d1dd385ecee394942eaf8bc` |
| `golang:1.27.5-trixie` (builds Caddy) | `sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50` |
| `grafana/k6:2.4.0` (load on the API) | `sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276` |
| `quay.io/keycloak/keycloak:26.8.4` | `sha256:d6fa62cdbf02f731d58ecc23d26dc90d3696a7bd839d6452189ad19b454bb165` |
| `prom/prometheus:v3.13.7` | `sha256:51c6c8c4b7866c76507995b1a16559e32ea8e96a75f77aba60d681ff40a973b9` |
| `grafana/grafana:13.4.1` | `sha256:5733544633c2af3000acf7cb689848aaa9a87f8562d15e3f27b3f0f1341263a7` |
| `grafana/tempo:3.1.2` | `sha256:9864b014568ad47fb5e8aab0a7b177c93fd4c0de73d80b2d7375a17cf0b0a731` |
| `otel/opentelemetry-collector:0.167.0` | `sha256:5aa3a4501ec3748a48ec7bc1558ce8803d8250f3f859cd8fbc789f3f771dac83` |

### Debian packages

Added to the database image of staging. The first has a checksum for each processor type in its [Dockerfile](../infra/docker/postgres/Dockerfile).

| Package | Version | Source |
|---|---|---|
| `pgbackrest` | 2.60.2-1.pgdg13+1 | PostgreSQL's package archive, which keeps every version |
| `libssh2-1t64` | 1.11.1-1+deb13u2 | Debian. When Debian replaces this version, the build fails until the new one is entered here |

### GitHub Actions

| Action | Version | Commit |
|---|---|---|
| `actions/checkout` | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| `actions/setup-node` | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` |
| `actions/upload-artifact` | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` |

## npm packages

All have rolling support unless noted. Source: npm registry.

| Area | Packages |
|---|---|
| Language | `typescript` 6.0.3 |
| API | `fastify` 5.12.10, `@fastify/swagger` 9.10.0, `@fastify/cookie` 11.1.6, `@fastify/helmet` 13.2.1, `@fastify/rate-limit` 11.3.1, `@fastify/cors` 11.4.3, `@fastify/type-provider-typebox` 6.3.1, `typebox` 1.4.12 |
| Database | `pg` 8.23.1, `node-pg-migrate` 9.0.1 |
| Auth | `openid-client` 6.9.1, `jose` 6.3.1 |
| Engine | `canonicalize` 5.1.0. **Dropped in slice 4.7:** `cron-parser`, see below |
| Telemetry | `pino` 10.4.0, `@prometheus-io/client` 0.16.1, `@opentelemetry/api` 1.10.0, `@opentelemetry/exporter-trace-otlp-http` 0.303.0, **added in slice 6.3:** `@opentelemetry/sdk-trace` 3.2.0 and `@opentelemetry/resources` 3.2.0. **Not installed:** `@opentelemetry/sdk-node`, see below |
| Web | `next` 16.5.3 (LTS to 2027-10-22; start upgrade by 2027-07-24), `react` and `react-dom` 19.3.1, `openapi-fetch` 0.17.0. **Not needed in slice 5.2:** `@xyflow/react`, see below |
| Development | `openapi-typescript` 7.13.0, `eslint` 10.17.0, `typescript-eslint` 8.77.0, `prettier` 3.10.3, `fast-check` 5.0.1, `testcontainers` and `@testcontainers/postgresql` 12.2.4, `@playwright/test` 1.66.1, `@types/node` 26.6.12, `@types/pg` 8.23.1, **added in slice 5.1:** `@types/react` 19.3.4 and `@types/react-dom` 19.3.0 |

**Check performed:** this set resolved together with strict peer checking and the override below: 443 lockfile entries, `npm audit` reported 0 known vulnerabilities. Only the metadata was resolved. Building and running on Node 26 is a Phase 1 check.

## Exceptions and findings

| Finding | Decision |
|---|---|
| TypeScript 7.1.2 is current, but `typescript-eslint` accepts only `<6.1.0` | Use 6.0.3 |
| `openapi-typescript` declares TypeScript `^5.x` | Use an npm override. Generation and strict type checking of a small sample API passed on 6.0.3, and again with the real API in Phase 2 |
| `cron-parser` 5.12.0 does not follow the approved clock-change rules. It moves a skipped 02:30 to 03:30, and runs a local time twice if the clocks repeat it. It also needs `luxon` (4.5 MB) | Not installed. Our own parser in `domain` uses Node's `Temporal`. Both gave the same times for 3,000 random simple expressions away from clock changes |
| `@xyflow/react` was in the plan "if needed". The console shows a graph and changes it through a form, so it needs a layout but no canvas for dragging | Not installed. About 200 lines of our own place the tasks, with tests that no two overlap. Drawing connections with the mouse would be a reason to look at it again |
| `@fastify/helmet` and `@fastify/cors` were in the plan. The API answers only with data and needs five fixed headers. Console and API share one origin, so no other origin is ever allowed | Not installed in slice 6.1. Tests check the headers, and that no CORS header is sent |
| `@opentelemetry/sdk-node` was in the plan. It installs 68 packages (40 MB), one with an install script | Not installed in slice 6.3. The approved exporter with two of its own parts, `sdk-trace` and `resources`, does what Relay needs with 10 packages (19 MB). Naming those two directly needs the owner's review ([ADR 0012](adr/0012-tracing-through-stored-context.md)) |
| `prom-client` is deprecated | Use its named replacement, `@prometheus-io/client`. It is pre-1.0, so keep it behind the `telemetry` package |
| Pre-1.0 packages: OpenTelemetry SDK, `openapi-fetch`, `@prometheus-io/client` | Exact pins; expect breaking changes in minor releases |
| The original specification named Compose v2; 5.8.1 is installed | v5 agreed on 2026-12-27. Docker documents [both as supported](https://docs.docker.com/compose/intro/history/), using the same Compose Specification |
| Local npm is 12.2.3; Node 26.15.1 bundles 11.21.3 | CI and images use the bundled 11.21.3; newer versions are accepted locally |
| `cpu-features`, `protobufjs` and `ssh2` have install scripts | Install with scripts disabled; allow individually only if needed |
| LGPL-3.0 terms apply to 14 entries, all optional platform binaries of `sharp`, used by Next.js image optimization | Not needed by the console. Image optimization is off, and the image build fails if they are present (confirmed in slice 5.1) |
| `ssh2`, `cpu-features` and `buildcheck` have no license field in the lockfile | Test-only, through `testcontainers`. Their license files were checked on 2026-12-27 and contain the MIT text |
| Fastify [GHSA-5jx6-q7gq-p2vm](https://github.com/fastify/fastify/security/advisories/GHSA-5jx6-q7gq-p2vm) (high) | Fixed in 5.12.9; the pin is newer. Also set `requestTimeout` |
| RabbitMQ 4.4 | Not used. Community support ends 2027-07-31, before a late-2027 adoption would make sense |
