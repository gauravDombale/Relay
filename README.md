# Relay

[![CI](https://github.com/gauravDombale/Relay/actions/workflows/ci.yml/badge.svg)](https://github.com/gauravDombale/Relay/actions/workflows/ci.yml)

A multi-tenant workflow engine built on TypeScript and PostgreSQL. It is designed to run versioned task graphs on distributed workers and to recover when they fail.

**Status: Phases 0 to 3 of 9 are complete, and so is the first release, R1.** You can sign in, create tenants, draft and publish workflows, and start and cancel runs. Workers execute them with demo handlers, and schedulers recover the tasks of crashed workers. A web console shows runs and a live timeline of every attempt. **Not built yet:** pausing, schedules, and changing anything in the console; that still needs the API. See [progress](docs/progress.md).

## Run it locally

You need Node 26.15.1 or a newer 26.x, npm 11.21.3 or newer, and Docker with Compose.

```sh
npm ci
npm run dev:up      # builds, migrates, and waits until everything is healthy
curl http://127.0.0.1:3000/health/ready
open http://localhost:3001     # the console; on Linux, use xdg-open
npm run dev:down    # stops everything and keeps the data
```

`dev:up` creates random passwords in `infra/.secrets/`, which Git ignores. To change the ports or the number of workers, copy `.env.example` to `.env`.

The database keeps its original passwords. If you delete `infra/.secrets/`, also run `npm run dev:reset -- --yes`, which **deletes the local database**.

## Try it

The local stack has a development login without a password. It is refused in production. Sign in to the console with the same name that you use here, such as `demo`, and you see that user's workspaces and runs.

```sh
api=http://localhost:3000
curl -c /tmp/relay-cookies -H 'content-type: application/json' -d '{"name":"demo"}' $api/auth/dev-login
curl -b /tmp/relay-cookies $api/api/v1/me      # shows your csrfToken, which every change needs
```

Send the token as `x-csrf-token` with `POST`, `PUT`, `PATCH` and `DELETE`. All routes are in [docs/api/openapi.json](docs/api/openapi.json).

To sign in through a real OpenID provider instead, start the stack with `npm run dev:up:keycloak` and open `http://localhost:3001`. The user is `demo`, and the password is in `infra/.secrets/keycloak_demo_password`. `npm run test:sign-in` checks the whole flow. Keycloak needs about 768 MB more memory.

## Check it

| Command | What it does |
|---|---|
| `npm run check` | Format, lint, types, unit and contract tests, in parallel |
| `npm run test:integration` | Tests against real PostgreSQL in Docker |
| `npm run test:e2e` | Tests the console in a real browser. Run `npx playwright install chromium` once before |
| `scripts/scan.sh secrets` | Searches the Git history for secrets |
| `scripts/scan.sh dependencies` | Checks npm advisories and signatures |
| `scripts/scan.sh image relay/api:dev` | Scans a built image |

`npm run test:load` runs a short load check; see the [results and their limits](docs/performance/phase-3-load.md). `test:chaos` and `demo:seed` are not built yet and fail on purpose.

## Design

- [Specification](docs/specification.md) and [product requirements](docs/product.md)
- [Architecture](docs/architecture.md) and [low-level design](docs/low-level-design.md)
- [Decision records](docs/adr/) and [threat model](docs/security/threat-model.md)
- [Backlog](docs/backlog.md)

Tasks will execute at least once. Relay does not claim exactly-once external effects.
