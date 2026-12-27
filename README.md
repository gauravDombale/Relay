# Relay

[![CI](https://github.com/gauravDombale/Stratum/actions/workflows/ci.yml/badge.svg)](https://github.com/gauravDombale/Stratum/actions/workflows/ci.yml)

A multi-tenant workflow engine built on TypeScript and PostgreSQL. It is designed to run versioned task graphs on distributed workers and to recover when they fail.

**Status: Phase 1 of 9, foundation.** The processes start, connect to the database, report health and stop cleanly. **They do not run workflows yet.** See [progress](docs/progress.md).

## Run it locally

You need Node 26.15.1 or a newer 26.x, npm 11.21.3 or newer, and Docker with Compose.

```sh
npm ci
npm run dev:up      # builds, migrates, and waits until everything is healthy
curl http://127.0.0.1:3000/health/ready
npm run dev:down    # stops everything and keeps the data
```

`dev:up` creates random passwords in `infra/.secrets/`, which Git ignores. To change the port or the number of workers, copy `.env.example` to `.env`.

The database keeps its original passwords. If you delete `infra/.secrets/`, also run `npm run dev:reset -- --yes`, which **deletes the local database**.

## Check it

| Command | What it does |
|---|---|
| `npm run check` | Format, lint, types, unit and contract tests, in parallel |
| `npm run test:integration` | Tests against real PostgreSQL in Docker |
| `scripts/scan.sh secrets` | Searches the Git history for secrets |
| `scripts/scan.sh dependencies` | Checks npm advisories and signatures |
| `scripts/scan.sh image relay/api:dev` | Scans a built image |

`test:e2e`, `test:chaos`, `test:load` and `demo:seed` are not built yet and fail on purpose.

## Design

- [Specification](docs/specification.md) and [product requirements](docs/product.md)
- [Architecture](docs/architecture.md) and [low-level design](docs/low-level-design.md)
- [Decision records](docs/adr/) and [threat model](docs/security/threat-model.md)
- [Backlog](docs/backlog.md)

Tasks will execute at least once. Relay does not claim exactly-once external effects.
