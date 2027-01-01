# Relay

[![CI](https://github.com/gauravDombale/Relay/actions/workflows/ci.yml/badge.svg)](https://github.com/gauravDombale/Relay/actions/workflows/ci.yml)

A multi-tenant workflow engine built on TypeScript and PostgreSQL. It is designed to run versioned task graphs on distributed workers and to recover when they fail.

**Status: 8 of 10 phases are complete (0 to 7), including the first release, R1, the web console, hardening, and delivery and recovery. Phase 8, benchmark and chaos tests, is in progress.** You can sign in, create tenants, draft and publish workflows, and start, pause, resume, cancel and rerun them. Schedules start them at set times, also when clocks change or a scheduler was down. Runs that take too long are cancelled. Workers execute them with demo handlers, and schedulers recover the tasks of crashed workers. Limits per tenant, run and task type keep one busy user from slowing down the others. In a web console you can build a workflow as a graph, publish it, look at its earlier versions, start it with a form made from its input schema, and watch every attempt live. You can also control runs, manage schedules, members, API tokens and limits, and read the audit log there. You can search runs by status, workflow and day, and see which workers there are and whether one can run your waiting tasks. The console works with the keyboard alone and on a phone. See [progress](docs/progress.md).

## What it promises, and what it cannot

Relay stores a run in PostgreSQL before it answers, so an accepted run survives the crash of any Relay process. It accepts one result for each task. But a task may be **started more than once**, because a worker can die after its task had an effect and before Relay heard of it. So each kind of task says what a repeat would do:

| Kind | A repeat | After a lost attempt |
|---|---|---|
| `PURE` | Changes nothing outside | Relay tries again |
| `IDEMPOTENT` | Is recognized by the provider, through the same key | Relay tries again with that key |
| `NON_IDEMPOTENT`, such as a charge without a key | May do it twice | Relay **stops**, and the task fails with `REVIEW_REQUIRED` |

In the last case a person must look at the provider to see whether it happened. Relay cannot find out. Before a rerun repeats such a task, somebody must confirm that they checked ([ADR 0003](docs/adr/0003-leases-fencing-at-least-once.md)).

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

The local stack has a development login without a password. It is refused in production. A new user has no workspace. Create one in the console, or let this command create one with example runs:

```sh
npm run demo:seed -- demo      # then sign in to http://localhost:3001 as "demo"
```

The examples succeed, retry, fail, get cancelled, and run slowly enough to watch. You can also use the API directly:

```sh
api=http://localhost:3000
curl -c /tmp/relay-cookies -H 'content-type: application/json' -d '{"name":"demo"}' $api/auth/dev-login
curl -b /tmp/relay-cookies $api/api/v1/me      # shows your csrfToken, which every change needs
```

Send the token as `x-csrf-token` with `POST`, `PUT`, `PATCH` and `DELETE`. All routes are in [docs/api/openapi.json](docs/api/openapi.json).

To sign in through a real OpenID provider instead, start the stack with `npm run dev:up:keycloak` and open `http://localhost:3001`. The user is `demo`, and the password is in `infra/.secrets/keycloak_demo_password`. `npm run test:sign-in` checks the whole flow. Keycloak needs about 768 MB more memory.

## Watch it

```sh
npm run dev:up:monitoring      # the same stack and data, with Prometheus, Grafana, Tempo and a collector
```

Open `http://localhost:3002` for the dashboard. The user is `admin`, and the password is in `infra/.secrets/grafana_admin_password`. Alerts are at `http://localhost:9090/alerts`. They are shown, but not sent to anybody. The four programs may use up to 768 MB together, so do not run them beside Keycloak on a small computer. `npm run dev:down` stops them too.

## Run it like production

```sh
npm run staging:up       # builds the last commit as a release, and starts it with production settings
npm run test:staging     # checks it from outside, through HTTPS
npm run staging:rollback # goes back to the release before
npm run staging:down     # stops it; data is kept
npm run staging:backup   # makes a backup now; otherwise one is made every day
npm run staging:restore  # brings a lost database back into a new place
```

Open `https://relay.localhost:8443`. The user is `demo`, and the password is in `infra/staging/.secrets/keycloak_demo_password`. The browser warns about the certificate, because only this stack trusts it. Staging can run beside the development stack.

Its backups are encrypted with `infra/staging/.secrets/backup_key`. **Keep a copy of that file elsewhere**: without it, no backup can be read. They lie on the same computer, so they do not help if the computer is lost. See [how to restore](docs/runbooks/restore.md).

## Check it

| Command | What it does |
|---|---|
| `npm run check` | Format, lint, types, unit and contract tests, in parallel |
| `npm run test:integration` | Tests against real PostgreSQL in Docker |
| `npm run test:e2e` | Tests the console in a real browser. Run `npx playwright install chromium` once before |
| `npm run test:alerts` | Pauses parts of the local stack, and checks that the alerts begin and end. Takes about 3 minutes and needs `dev:up:monitoring` |
| `npm run release` | Builds production images from the last commit, and records exactly which they are |
| `npm run test:release` | Checks such a build, and that changed images are refused. Takes about a minute |
| `npm run test:upgrade` | Upgrades the running staging stack under load and goes back. Takes about 5 minutes |
| `npm run test:restore` | Kills the database of the running staging stack and brings it back from the backups. Takes about 5 minutes |
| `npm run test:previous` | Runs the tests of the previous version on today's schema. Takes about 3 minutes |
| `scripts/scan.sh secrets` | Searches the Git history for secrets |
| `scripts/scan.sh stack` | Searches the logs, settings and images of the local stack for its own passwords; needs `dev:up` |
| `scripts/scan.sh dependencies` | Checks npm advisories and signatures |
| `scripts/scan.sh image relay/api:dev` | Scans a built image |

`npm run test:load` runs a short load check; see the [results and their limits](docs/performance/phase-3-load.md). `npm run benchmark` measures longer, repeats, and records what each program did; see [how to read it](docs/performance/benchmark.md). `test:chaos` is not built yet and fails on purpose.

## Design

- [Specification](docs/specification.md) and [product requirements](docs/product.md)
- [Architecture](docs/architecture.md) and [low-level design](docs/low-level-design.md)
- [Decision records](docs/adr/) and [threat model](docs/security/threat-model.md)
- [What to do when an alert fires](docs/runbooks/alerts.md), [when the database is lost](docs/runbooks/restore.md), and [how to upgrade, go back and replace a password](docs/runbooks/upgrade.md)
- [What high availability would need and cost](docs/high-availability.md). Relay runs on one computer and is not highly available
- [Backlog](docs/backlog.md)

Tasks will execute at least once. Relay does not claim exactly-once external effects.
