# AGENTS.md: Relay

Relay is a multi-tenant workflow engine in TypeScript and PostgreSQL. It publishes immutable, versioned task graphs, runs them on distributed workers, and recovers from failures. It is also a portfolio project, so clear reasoning and honest evidence matter as much as features.

This file holds the rules for every session. Details live in `docs/`.

## Read first

1. [docs/progress.md](docs/progress.md): current phase, open decisions, next action. **Always read this.**
2. [docs/backlog.md](docs/backlog.md): the slice you are about to build.
3. The parts of these that your slice touches:

| Document | Contains |
|---|---|
| [docs/specification.md](docs/specification.md) | Full requirements, approved stack, phase gates |
| [docs/low-level-design.md](docs/low-level-design.md) | Schema, state machines, transactions, API |
| [docs/architecture.md](docs/architecture.md) | Processes, packages, deployment |
| [docs/adr/](docs/adr/) | Decisions and their reasons |
| [docs/failure-matrix.md](docs/failure-matrix.md) | Expected behaviour for each failure |
| [docs/security/threat-model.md](docs/security/threat-model.md) | Threats and controls |
| [docs/dependencies.md](docs/dependencies.md) | Exact versions |

If documents disagree, follow this file, then the specification, then accepted ADRs, then the low-level design. Report the conflict; do not resolve it silently.

## How to work

1. Inspect the repository, including the README and any nested AGENTS.md, and preserve the owner's changes.
2. Work on the earliest incomplete phase, in backlog order, one reviewable slice at a time.
3. Before editing, state the scope, risks, trade-offs and tests. Write tests for invariants first.
4. Deliver working behaviour with its migrations, tests, failure handling and docs. Leave the project runnable, with no production TODOs in finished scope.
5. Record exact check results, blockers and the next action in `docs/progress.md`.
6. **Stop at every phase gate for owner approval.** Fix regressions before new work.

**Ask the owner before:** starting a new phase, adding a dependency or changing the architecture (also needs an ADR), destructive changes, paid resources, external deployment, or force-pushing.

**Never:** invent or overstate results, weaken security or tests to make them pass, skip a test without explaining why, or claim compliance, production users or high availability without proof.

## Technology limits

- Use Node 26 and TypeScript 6.0.x. No Java or .NET.
- Build the engine ourselves. Do not use Temporal, Airflow, n8n, BullMQ or another workflow engine, and do not copy proprietary interfaces.
- No Redis, Kafka, RabbitMQ or Kubernetes without measured need and approval.
- No unnecessary microservices.
- No ORM in the engine. Use parameterized SQL and explicit transactions.
- No custom cryptography or password system.
- Pin exact versions, image digests and CI action SHAs. No prerelease, floating or end-of-life versions.

## Correctness invariants

Breaking any of these is a bug, even if tests pass.

1. **PostgreSQL is the only authority** for state, queue and history. Never rely on process memory, caches, notifications or the browser.
2. **A state change is one transaction:** task, attempt, counters, child readiness and event commit together. Return `202` only after commit.
3. **Lock order:** idempotency key → schedule → `tenant_runtime` → run → tasks by ID → attempts and events. Heartbeats lock only their own task row.
4. **Never hold the tenant lock across a network round trip.** Each transition is one database function call ([ADR 0004](docs/adr/0004-lock-order-and-transition-functions.md)).
5. **No external calls inside a transaction.** Commit the claim before running the handler.
6. **Fence every heartbeat and completion.** Require the current fence, the expected state and an unexpired lease. Stale results change nothing.
7. **Use the database clock:** `clock_timestamp()`, read after the locks are held.
8. **Execution is at least once.** Never claim exactly-once external effects. The provider idempotency key stays the same across attempts.
9. **Never automatically repeat an ambiguous `NON_IDEMPOTENT` task.** Fail it with `REVIEW_REQUIRED`.
10. **Published versions and terminal runs are immutable.** A rerun is a new run.
11. **Bound everything:** queues, pools, batches, payloads, retries, streams and time. No unbounded `Promise.all`.

## Security rules

- Put the tenant in every key, foreign key, query and event. Take it from verified membership, never from a header.
- Keep row-level security forced. Runtime roles never own tables, bypass RLS or act as superuser.
- Validate every input, including filters. Treat handler, provider and AI output as untrusted data.
- Never put secrets in Git, images, logs, events, errors or example files.
- No shell, `eval` or arbitrary code execution. Register only reviewed handlers.
- The development login must be impossible under production configuration.
- No public exposure before the Phase 6 gate.

## Code rules

- Dependencies point inward: apps → application, persistence, config, telemetry; application → domain and contracts; persistence implements application ports. No cycles or imports between apps.
- `domain` is pure: no HTTP, database, environment, framework, clock or randomness. Inject them.
- Strict TypeScript: no explicit `any`, unsafe assertions or unchecked input.
- Test concurrency against real PostgreSQL, never mocks or SQLite. Use barriers and bounded waits, not arbitrary sleeps.
- Keep the SQL transition functions and the `domain` transition table in agreement through the parity test.
- Migrations expand first and contract later, so the previous application version keeps working.

## Commands

| Command | Purpose |
|---|---|
| `npm ci` | Install exactly what the lockfile says |
| `npm run check` | Format, lint, types, unit and contract tests, in parallel |
| `npm run test:integration` | Real PostgreSQL tests; needs Docker |
| `npm run format` | Fix formatting |
| `npm run dev:up`, `dev:down` | Start or stop the local stack; data is kept |
| `npm run dev:up:keycloak` | Start the local stack with a real sign-in provider |
| `npm run dev:up:monitoring` | Start the local stack with dashboards, alerts and traces |
| `npm run test:alerts` | Break the local stack for some minutes and check its alerts; needs `dev:up:monitoring` |
| `npm run test:sign-in` | Check a real sign-in; needs `dev:up:keycloak` |
| `npm run db:migrate` | Apply migrations to the local stack |
| `npm run demo:seed -- <name>` | Give a development user a workspace with example runs; needs `dev:up` |
| `npm run test:e2e` | Builds the console and tests it in a real browser; needs Docker and `npx playwright install chromium` |
| `npm run test:load` | Short load check on real processes; needs Docker |
| `npm run benchmark` | Repeated measurement with raw results; needs Docker and a quiet computer |
| `npm run benchmark:api` | Load on the API with k6, while workers execute what it starts; needs the same |
| `npm run release` | Build the production images of the last commit and record their IDs |
| `npm run staging:up`, `staging:down` | Run a release of the last commit with production settings, on this computer; data is kept |
| `npm run test:staging` | Check the running staging stack from outside |
| `npm run staging:rollback` | Give staging back to the release before, without an interruption |
| `npm run staging:backup`, `staging:check-backups` | Make and check a backup of staging now |
| `npm run staging:restore` | Restore staging's database into a new volume; needs `staging:down` |
| `npm run test:restore` | Lose staging's database and restore it, measured; needs `staging:up` |
| `npm run test:upgrade` | Upgrade the running staging stack under load, and go back; needs `staging:up` |
| `npm run test:previous` | Run the tests of the version before the newest migration on today's schema; needs Docker |
| `npm run test:release` | Check that build in a separate copy; needs Docker |
| `npm run openapi` | Rewrite `docs/api/openapi.json` and the console's types after changing routes |
| `scripts/scan.sh` | Scans: secrets in Git, secrets in the running local stack, dependencies, SBOM and images |

Commit only when `npm run check` and the relevant integration tests pass. Do not pipe their output in a way that hides the exit code.

`test:chaos` is not built yet. A script whose feature does not exist must say so and fail, not pretend to pass.

## Done means

Acceptance tests pass, failure and security paths are tested, migrations and rollback are considered, docs match the code, versions are locked, and remaining limits are written down.
