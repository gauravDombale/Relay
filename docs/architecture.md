# Architecture (HLD)

Status: **Approved 2026-12-27.** See the [low-level design](low-level-design.md) for schema, transactions and sequences.

## Principles

1. PostgreSQL is the only authority for state, queue and history. Losing any other process loses no accepted work.
2. One database transaction per state transition. No dual writes.
3. The tenant lock is never held across a network round trip ([ADR 0004](adr/0004-lock-order-and-transition-functions.md)).
4. External calls never happen inside a transaction.
5. Everything is bounded: pools, batches, queues, payloads, retries and time.

## System context

```mermaid
flowchart LR
  dev[Author / operator / viewer] -->|HTTPS, session cookie| relay[Relay]
  svc[Service principal] -->|HTTPS, API token| relay
  relay -->|OIDC code + PKCE| idp[Identity provider]
  relay -->|allowlisted egress, Phase 4+| ext[External providers]
  relay -->|metrics, traces, logs| obs[Monitoring]
```

## Containers

```mermaid
flowchart TD
  B[Browser] --> W[web: Next.js, one origin]
  T[API clients] --> A[api: Fastify]
  W -->|forwards /api and /auth unchanged| A
  A -->|role relay_api, RLS enforced| D[(PostgreSQL 18)]
  S[scheduler x N] -->|role relay_scheduler, functions only| D
  K[worker x N] -->|role relay_worker, functions only| D
  K --> E[Approved providers]
  M[migration job] -->|role relay_migrator| D
  A & S & K --> O[OpenTelemetry / Prometheus]
```

| Container | Responsibility | State held in memory | If it dies |
|---|---|---|---|
| `api` | Auth, validation, commands, queries, event streams | None that matters | Clients retry; idempotency keys prevent duplicates |
| `scheduler` | Due schedules, retry promotion, expired leases, run timeouts, reconciliation, retention | None | Another replica continues; due work waits in the database |
| `worker` | Claim, execute, heartbeat, complete | Running handlers | Leases expire and tasks are reclaimed |
| `web` | Console pages; forwards `/api` and `/auth`, so the browser sees one origin | None | The API and engine are unaffected |
| `migrate` | Schema changes, run as a separate job | None | Rerun under the migration lock |

**Same origin.** [ADR 0006](adr/0006-api-and-sse.md) asks for a reverse proxy in front of the console and the API. Since slice 5.1 the console's own server does this job, so there is no extra container ([ADR 0010](adr/0010-console-as-same-origin-proxy.md)). It makes no access decisions and holds no secrets; the pages read everything through the public API with the user's session. A dedicated proxy with TLS can replace it in Phase 7 without changing either program.

**Who is asking.** The API limits requests per address. Browsers reach it through the console, so the console reports the address it really sees, and the API believes only the proxies in `TRUSTED_PROXIES`. In the local stack the two share a network of their own, and the console cannot reach the database ([ADR 0011](adr/0011-request-limits-per-address.md)).

**Following a run.** Each run stores the trace of what started it, so the API's request and every worker's attempt appear in one trace, and their logs carry its ID. Spans go straight from each process to a collector, if one is configured. Nothing waits for it ([ADR 0012](adr/0012-tracing-through-stored-context.md)).

**Watching the system.** With the profile `monitoring`, Prometheus reads the numbers of every process and decides about [alerts](low-level-design.md#11-metrics-and-alerts), the collector passes traces to Tempo, and Grafana shows both. These programs share a network with the API, the schedulers and the workers, but not with the database or the console. Relay works the same without them.

Scheduler replicas are all active. They coordinate with row locks and unique constraints, so no leader election is needed.

## Components

```mermaid
flowchart TD
  subgraph apps
    api; scheduler; worker; web
  end
  api & scheduler & worker --> application
  api & scheduler & worker --> persistence
  api & scheduler & worker --> config
  api & scheduler & worker --> telemetry
  web --> contracts
  application --> domain
  application --> contracts
  persistence -->|implements ports| application
  persistence --> domain
  worker --> tasksdk[task-sdk]
  tasksdk --> contracts
```

| Package | Contains | Must not contain |
|---|---|---|
| `domain` | Graph compiler, transition table, retry policy, reference resolution | HTTP, SQL, environment, clock, randomness |
| `application` | Commands, queries, ports, authorization policy | SQL, HTTP types |
| `persistence` | Migrations, SQL functions, repositories, pools | Business decisions not present in `domain` |
| `contracts` | JSON Schemas, event types, generated client types | Logic |
| `task-sdk` | Handler interface and trusted registry | Database access |

Package boundaries are enforced by lint rules and TypeScript project references in Phase 1.

**Where transition logic lives.** The `domain` transition table is the specification. SQL functions apply transitions atomically. A test generates every state and event pair from the table and checks that the SQL functions agree, so the two cannot drift silently.

## Main data flows

1. **Publish:** draft → validate and compile → canonical JSON → SHA-256 → immutable version row.
2. **Start:** authorize → validate input → one `start_run` call writes the run, tasks, edges and first event → `202`.
3. **Execute:** worker claims a batch → commits → resolves inputs → runs the handler → one `complete_task` call records the outcome and readies the children.
4. **Recover:** scheduler finds expired leases → records a failed attempt → retries, fails, or marks for review.
5. **Observe:** the API reads `run_events` by sequence number and streams them, with one reader per watched run ([live events](low-level-design.md#live-events)).

## Deployment

**Local:** Docker Compose with Postgres, a migration job, API, scheduler, workers and web. Keycloak and monitoring are optional profiles, because this development machine gives Docker about 3 GB of memory.

| Service | Memory limit |
|---|---|
| Postgres | 768 MB |
| api, scheduler, worker (each) | 192 MB |
| web | 256 MB |
| Keycloak (profile `auth`) | 768 MB |
| Prometheus, Grafana, Tempo, Collector (profile `monitoring`) | 768 MB in total |

The core stack with two workers needs about 1.8 GB. Running both optional profiles at once needs about 3.3 GB and will not fit. These are budgets to verify in Phase 1. The console used 156 MB when measured in slice 5.1, and the four monitoring programs 237 MB in slice 6.4.

**Releases:** `npm run release` builds the six images from one commit and writes `artifacts/releases/<version>.json` with the content ID of each. The version is the first 12 characters of the commit.

- The source comes from the commit, not from the folder. A change that nobody committed cannot get in.
- `node scripts/release.mjs verify <file>` refuses an image that is missing, was replaced, comes from another commit, runs as root, or contains the development login, a shell or test code.
- A release never changes. Building the same commit again returns the existing one after checking it.
- The programs name their version in every log line, in `relay_build_info` and in traces. In production, they refuse to start without one.
- The images stay on the computer that built them. Relay uses no registry yet. CI builds, checks and scans a release for each push, but does not publish it.

**Staging:** `npm run staging:up` runs a release with production settings on this computer, at `https://relay.localhost:8443`. It shares nothing with the development stack.

```mermaid
flowchart LR
  V[Visitor] -->|HTTPS, the only open port| P[proxy: Caddy]
  P --> W[web] --> A[api]
  P --> K[Keycloak, stands in for a sign-in provider]
  A -->|HTTPS, through the proxy| P
  A & S[scheduler] & R[workers] -->|TLS 1.3, certificate checked| D[(Postgres)]
  D -->|changes, every minute, encrypted| B[(Backups)]
  C[backup] -->|daily backup, hourly check| B
  C -->|socket, files read-only| D
```

- Each arrow is a network of its own, and none except the proxy's has a way out of the computer. The API reaches the sign-in provider, but nothing else outside.
- The database refuses connections that are not encrypted. Its key is created in its container and stays there.
- The proxy creates the certificate for HTTPS. `npm run test:staging` trusts only that one; a browser shows a warning.
- All programs together took about 570 MB when measured without load. Monitoring is not part of staging yet.
- This is one computer, so it is not highly available.

**Upgrade and rollback in staging** ([ADR 0014](adr/0014-upgrades-beside-the-old-release.md)): `npm run staging:up` puts the release of the last commit in the place of a running one. `npm run staging:rollback` goes back to the one before.

```mermaid
flowchart LR
  P[proxy] -->|all new requests| G
  P -.->|open requests only, until they end| B
  subgraph G[green: new release]
    W2[web] --> A2[api]
    S2[scheduler, workers]
  end
  subgraph B[blue: old release]
    W1[web] --> A1[api]
    S1[scheduler, workers]
  end
  G & B --> D[(Postgres, new schema)]
```

- The migration runs first. The new programs then start beside the old ones, one after another, and must be ready before the proxy switches.
- If anything fails before the switch, the old release goes on untouched.
- A rollback keeps the new schema. So a migration must never take away what the version before needs.
- `npm run test:upgrade` does both under load, with a real new migration. `npm run test:previous` runs the tests of the version before the newest migration on today's schema.
- An upgrade does not replace the proxy, the database or the sign-in provider, because each exists once. For these, run `npm run staging:down` and `staging:up`. That is an interruption; the data is kept.

**Backups of staging** ([ADR 0015](adr/0015-backups-with-pgbackrest.md), [details](low-level-design.md#12-backups-and-restore)): the database image is the official one with pgBackRest. `backup` has no network. The backups have a volume of their own on the same computer, so they do not help if the computer is lost.

**HA reference (design only, not deployed):**

```mermaid
flowchart TD
  LB[TLS load balancer] --> A1[api, zone A] & A2[api, zone B]
  A1 & A2 --> PG[(Managed Postgres, primary zone A)]
  S1[scheduler A] & S2[scheduler B] --> PG
  W1[workers A] & W2[workers B] --> PG
  PG -->|synchronous standby| PG2[(Standby, zone B)]
  PG -->|WAL archive + base backup| OBJ[Encrypted off-site storage]
```

[The design](high-availability.md) says what each failure would do, what it would cost and what is still missing.

Failover with an **asynchronous** standby can lose acknowledged runs. The zero-loss durability target therefore needs a synchronous standby, which adds commit latency and lengthens tenant lock holds.

## Connection budget

`max_connections = 100`

| Client | Replicas × pool | Connections |
|---|---|---|
| api | 2 × 10 | 20 |
| scheduler | 2 × 3 | 6 |
| worker | 4 × 5 | 20 |
| worker, demo provider | 4 × 2 | 8 |
| Migration, monitoring, admin reserve | | 7 |
| **Total** | | **61** |

A worker runs 10 tasks on 5 connections because handlers hold no engine connection while executing. The demo provider stands in for an external service. It lives in its own database schema and has its own small pool, so that slow provider calls cannot delay heartbeats.

## Main risks

| Risk | Impact | Response |
|---|---|---|
| Tenant lock limits a single busy tenant | Throughput plateau | Single-call functions, batching, early load check ([measurement](performance/tenant-lock-spike/README.md)) |
| Logic in both TypeScript and SQL | Drift | Generated parity test over the whole transition table |
| Postgres serves as both queue and store | Vacuum and index churn | Partial indexes, retention, `EXPLAIN` with seeded data |
| Non-idempotent providers | Duplicate side effects | Declared effect class; ambiguous outcomes stop for review |
| Scope exceeds available time | Unfinished project | R1 is useful on its own |
