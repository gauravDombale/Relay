# Relay specification

Full requirements for Relay, a distributed workflow orchestration engine. Moved from AGENTS.md on 2026-12-27 with the owner's agreed changes, which are marked **[added]** or **[changed]**. Agent working rules stay in [AGENTS.md](../AGENTS.md). What is built and tested is in [progress.md](progress.md). Support review: 2026-12-27.

## 1. Mission

Build an original multi-tenant workflow engine: publish immutable versioned DAGs, trigger/schedule runs, execute on distributed workers, observe and recover. Prioritize correctness, resilience, security and measured performance; showcase system design. Technology and scope prohibitions are in AGENTS.md.

## 2. Scope and measurable requirements

v1: tenant/RBAC/tokens, draft/publish/trigger/cron, DAG fan-out/fan-in, leases/fencing/retries/recovery, pause/resume/cancel/rerun, timeline/audit/DLQ inspection, trusted plugins, portal, observability, CI/CD, disaster recovery and tests.

Non-goals: arbitrary code/shell, dynamic/cyclic graphs, external distributed transactions, active-active regions, billing, compensation DSL, exactly-once external effects. No Redis/Kafka/Kubernetes without measured need and approval.

Provisional engineering targets, NOT achieved results:

| Metric | Target, under declared test workload |
|---|---|
| Start-run API | p95 <=250ms at 50 accepted starts/s; includes DB commit |
| Dispatch latency | p95 <=2s from eligibility to claim while capacity available |
| Task throughput | >=250 short deterministic tasks/s for 10min on stated hardware |
| Recovery | expired task reclaimed <=lease TTL +10s at nominal load |
| Durability | no accepted-run or committed internal transition loss in tested process crashes, intact DB |
| API availability | 99.9% monthly design target for a suitable HA deployment, not single-host demo |
| DR | target RPO <=5min, RTO <=60min; verify by restore or disclose failure |
| Tenant isolation | zero cross-tenant reads/writes in authorization tests |

Capacity: 50 runs/s × 5 tasks = 250 tasks/s, 900k tasks/hour. Model rows/events/indexes/WAL/payloads/retention/pools; test. Initial caps: 100 nodes, 500 edges, depth50, 1MiB definition, 256KiB task input/output each, 5 attempts incl first, 15min/attempt, 30-day completed history. **[added]** Run duration 24h default, 7 days maximum. Validate limits. Define workload, hardware, error budget/SLO windows. **[changed]** The peak rate is a 10-minute burst target; 30-day retention is sized for the separate steady-state workload in the [capacity model](performance/capacity-model.md).

## 3. Approved tech stack and version policy

Prefer actual LTS where available and stable maintained dependencies where not. Some packages have rolling support, not a formal LTS; do not mislabel or silently use EOL software. Use community/free support unless owner approves otherwise.

| Layer | Approved release line / implementation | Support |
|---|---|---|
| Runtime | Node.js 26.x Active LTS (Lithium), latest secure patch | EOL 2029-04-30 |
| Language | TypeScript stable compatible with Node 26, Fastify 5 and Next 16 | rolling; **[changed]** 6.0.x until typescript-eslint supports 7.x ([ADR 0001](adr/0001-typescript-node-fastify.md)) |
| API | Fastify 5.x, >=5.12.10 and latest patched stable 5.x | published LTS policy tied to next major; verify Node 26 in CI |
| Frontend | Next.js 16.x Active LTS; compatible stable React/React DOM same version | Next LTS; React rolling |
| Database + initial queue | PostgreSQL 18.x (18.7 baseline or newer patched 18.x) | supported through 2030-11-14 |
| SQL | node-postgres (pg), maintained stable | parameterized SQL, explicit transactions, no ORM in core engine |
| Migrations | maintained node-pg-migrate or approved SQL migration runner | versioned SQL, explicit migration job |
| Contracts | Fastify static JSON Schema + compatible stable Swagger/OpenAPI plugin | typed generated API client |
| Workspace | npm compatible with Node 26; npm workspaces | package-lock.json, npm ci |
| UI | CSS modules or stable Tailwind; stable @xyflow/react if needed | rolling; accessible original interface |
| Metrics | Prometheus 3.13.x LTS | support through 2027-07-31 |
| Dashboards/traces | supported Grafana stable (13.4.x baseline if verified), OpenTelemetry JS SDK + Collector and supported trace backend | rolling support, verify all pins |
| Testing | node:test, Testcontainers, Playwright, k6 stable | node:test inherits runtime LTS; others rolling |
| Platform | Ubuntu 24.04 LTS host; Docker Engine stable, **[changed]** Compose v5 stable (v2 also accepted), supported Node Debian-based image | OS standard support until May 2029; other tools rolling |
| CI/CD | GitHub Actions official maintained actions pinned by immutable SHA | least privilege |
| Auth | OIDC Authorization Code + PKCE, trusted provider, maintained jose/session libraries; **[added]** Keycloak for local use | no custom crypto/password system |
| Optional broker | RabbitMQ 4.4.x community supported only after Phase 8 ADR/approval | community EOL 2027-07-31; extended LTS is commercial, not required for v1 |

**Lifecycle procedure:** Phase 0 verifies upstream availability, compatibility, license and advisories, then pins exact patches in .nvmrc/.node-version, engines/packageManager, direct dependencies and npm lockfile. Pin image digests and CI action SHAs. No floating latest, prereleases or EOL software. Maintain docs/dependencies.md (installed version, official source, support/EOL or next review, verification date, upgrade plan). Node 24 LTS fallback only with owner's approval. Verify lockfile, SBOM, vulnerability/secret/image scans. Review support monthly, advisories weekly, patch promptly; plan migrations >=90 days before EOL. Rolling-support exceptions documented. No unresolved exploitable high/critical issue absent explicitly approved time-bounded mitigation.

Official lifecycle references (refresh during implementation):
- https://nodejs.org/en/about/previous-releases ; https://github.com/nodejs/Release#release-schedule
- https://fastify.dev/docs/latest/Reference/LTS/ ; https://github.com/fastify/fastify/releases
- https://github.com/fastify/fastify/security/advisories/GHSA-5jx6-q7gq-p2vm
- https://nextjs.org/support-policy ; https://react.dev/community/versioning-policy
- https://www.postgresql.org/support/versioning/
- https://prometheus.io/docs/introduction/release-cycle/
- https://grafana.com/docs/grafana/latest/upgrade-guide/when-to-upgrade/
- https://ubuntu.com/about/release-cycle ; https://docs.docker.com/engine/install/
- https://www.rabbitmq.com/release-information
- https://go.dev/doc/devel/release (Go has no formal LTS branch; TypeScript/Node chosen instead)

## 4. Architecture and codebase

Start modular monorepo, separately deployable process roles, PostgreSQL authoritative for state and durable queue. API has no scheduler in-memory state. Workers scale independently. Prefer one durable transaction over a distributed dual write. Use real distributed coordination through Postgres. **[added]** Each state transition is one PL/pgSQL function call; the domain transition table is its specification and a generated parity test keeps them in step ([ADR 0004](adr/0004-lock-order-and-transition-functions.md)).

```mermaid
flowchart TD
  B[Developer browser / SDK] --> W[Next.js portal]
  B --> A[Fastify API]
  W --> A
  A --> P[(PostgreSQL: state, queue, events)]
  S[Scheduler / reconciler replicas] --> P
  X[Worker replica 1] --> P
  Y[Worker replica N] --> P
  X --> E[Approved external providers]
  Y --> E
  A --> O[Telemetry]
  S --> O
  X --> O
  Y --> O
  O --> M[Prometheus / Grafana / traces]
```

```text
/
  AGENTS.md
  README.md
  package.json / package-lock.json / tsconfig.base.json
  .nvmrc / .node-version / .env.example
  apps/
    api/           # Fastify routes, RBAC, OpenAPI, SSE
    scheduler/     # cron, timers, expired leases, reconciliation
    worker/        # claims, heartbeat, task handlers, shutdown
    web/           # Next.js developer console
  packages/
    domain/        # pure graph/state machine, policies
    application/   # commands, queries, use cases, ports
    persistence/   # SQL repositories, transactions, migrations
    contracts/     # schemas, types, event versioning
    task-sdk/      # task interface and trusted registry
    config/        # validated per-service env
    telemetry/     # structured logs, metrics, tracing
    test-support/  # factories, clocks, barriers
  infra/
    compose.yaml / docker/ / monitoring/ / deployment/
  scripts/
  tests/
    integration/ / e2e/ / chaos/ / load/
  docs/
    specification.md / product.md / architecture.md / low-level-design.md
    dependencies.md / backlog.md / failure-matrix.md / progress.md / adr/ / api/
    security/ / runbooks/ / performance/
```

Dependency direction: apps -> application/persistence/config/telemetry; application -> domain+ports/contracts; persistence implements ports. Domain no HTTP/DB/env/framework/clock. No app-internal cross-imports/cycles/globals. Inject time/random/adapters. Strict TS; no explicit any, unsafe assertions or unchecked inputs. Bounded async I/O, no unbounded Promise.all; trusted CPU tasks use bounded worker_threads only via ADR.

## 5. Workflow definitions and state machines

Drafts mutable via revision/If-Match. Publish validates and generates immutable (workflow_id, version_no, content_hash) snapshot; canonical JSON hash. Runs pin version and validated inputs. Node fields: id, type, handlerVersion, dependsOn[], typed config/input refs, timeoutMs, retry {maxAttempts, baseDelayMs, maxDelayMs}. Example fetch -> {extract, classify} -> notify. Kahn topological sort O(V+E); reject duplicates, missing deps, cycles, excess size/depth, unknown handler/config/version and invalid retry limits. References use explicit bounded structured paths into run input or prerequisite output; no eval, prototype traversal or cross-run refs. Multiple roots/sinks supported. Preserve pinned handler versions while runs are active.

**[added]** Each handler declares an effect class, stored with the published version: PURE, IDEMPOTENT or NON_IDEMPOTENT ([ADR 0003](adr/0003-leases-fencing-at-least-once.md)). Fan-in input above the task input cap fails permanently with INPUT_TOO_LARGE. Optional runTimeoutMs cancels the run with reason RUN_TIMEOUT; paused time counts.

Run states:
- QUEUED -> RUNNING on first claim, PAUSED or CANCELLING.
- RUNNING -> PAUSED, CANCELLING, SUCCEEDED, FAILED.
- PAUSED -> RUNNING/QUEUED on resume; or CANCELLING/terminal when admitted in-flight work settles. Pause means no new claims; existing work may finish.
- CANCELLING -> CANCELLED once active attempts settled or expired. Cancel wins if its transaction linearizes before completion; past successes remain, external effects not undone.
- Terminal states immutable; rerun creates a NEW run with explicit version and new idempotency key. **[added]** Rerun mode FULL starts over; FROM_FAILED imports succeeded outputs into the new run and executes the rest. REVIEW_REQUIRED nodes need explicit, audited operator acknowledgement.

Task states:
- BLOCKED -> READY only when all parents SUCCEEDED; roots start READY.
- Parent final FAILED/SKIPPED/CANCELLED -> SKIPPED blocked descendants; independent branches continue. Cancel overrides pending states.
- READY -> RUNNING only on valid claim; pending tasks -> CANCELLED on cancel.
- RUNNING -> SUCCEEDED/FAILED/RETRY_WAIT/CANCELLED via fenced transition (timeout/expiry is failed attempt).
- RETRY_WAIT -> READY at due time unless cancelling; exhausted/nonretryable => FAILED.
- Run SUCCEEDED iff all tasks succeeded; FAILED when all terminal with final failure and no cancellation; no terminal re-entry.
- Derive counters transactionally; reconciliation reports impossible state; never use browser state, cache or message as authority. Controls idempotent or explicit 409 for invalid transition. Write transition table and test every edge/invalid edge.

## 6. Persistence and distributed correctness

Postgres normalized relational keys, JSONB bounded payloads. UUIDs via crypto.randomUUID; UTC timestamptz, nonnegative bigint per-run event seq serialized as string. Tenant key on all owned relations; composite unique constraints/FKs prevent cross-tenant link. NOT NULL, state/range CHECKs, reviewed migrations.

Tables (LLD elaborates columns/indexes):
- tenants, users (issuer+subject unique), memberships (tenant,user,role), api_tokens (hashed, scoped, expires/revoked), tenant_limits, tenant_runtime (active counters).
- workflows, workflow_drafts (revision), workflow_versions (unique tenant/workflow/version, immutable definition/hash).
- workflow_schedules (pinned version, timezone, cron, next_fire_at, policy), schedule_firings (unique tenant/schedule/scheduled_at, run).
- workflow_runs (version FK,status,input,counters,next event seq,requested_by,timestamps).
- task_runs (unique tenant/run/node,state,available_at,attempt_count,lease_owner,lease_token/fence,lease_expires_at,attempt_deadline,handler version,output/error); task_edges (tenant/run/parent/child materialized at start).
- task_attempts (unique tenant/task/attempt_no, fence, timestamps, outcome/error); run_events (append-only unique tenant/run/seq, type, payload version); audit_events (actor, action, resource, time, outcome, request).
- idempotency_keys (unique tenant/actor/operation/key, request_hash, result, expiry); optional event_outbox/inbox only for external delivery. Dead jobs are indexed FAILED tasks/attempts, not a second authority.

Index based on queries: partial ready/due queue (available_at, tenant/order), RUNNING lease expiration, enabled schedules due time, tenant history (created_at,id), version uniqueness, parent/child edges, event cursor. EXPLAIN ANALYZE with seeded realistic data; partition only with evidence. Bounded retention jobs never purge active/referenced versions.

### Transaction and locking invariants

1. Start-run transaction verifies authorization/quotas/idempotency hash, inserts run, materializes tasks/edges (roots READY), initial event; 202 only after commit. Concurrent same key+request returns same run; changed request =>409. Canonical request hash and TTL >=24h; not perpetual dedup.
2. State change, attempt/counter, descendant readiness and corresponding event commit atomically. No external I/O inside DB transaction. Event seq assigned under run lock; no global sequence assumed to reflect commit order.
3. Lock order for ALL claims, completions, controls, recovery: tenant_runtime row -> run row -> task rows in stable ID order -> attempt/events. **[added]** Idempotency key, then schedule, precede tenant_runtime where used. Never hold the tenant lock across a client round trip; one claim transaction serves one tenant. Heartbeats lock only their own task row. Read candidates first in bounded scans; lock in this order, recheck state/time/quota, claim. NOWAIT/SKIP LOCKED on appropriate rows; never prelock task in inverse order. Deadlock/serialization retries bounded with jitter; only repeat safe local transactions. Concurrent integration tests enforce order and race behavior.
4. Use database clock for leases/due time (clock_timestamp() for wall time), short transactions, statement/lock/idle timeout, bounded per-role pools and acquisition timeout; total pooled connections across replicas capped. Parameterized SQL with transaction client, not independent pool queries.
5. Guarded UPDATE WHERE tenant/task/token/state and valid lease/deadline. Reject stale completion. Fencing, constraints and DB locks, not process mutexes. Stale events never mutate history.
6. Enforce tenant/run/task-type concurrency and global backlog limits atomically. Claim no more than available worker slots. Fair tenant round-robin or age-based bounded batches; test noisy neighbor and counter reconciliation.

### Worker protocol

Worker has unique startup instance id and configurable bounded I/O concurrency (default 10). Poll with jitter/idle backoff (250ms–2s initial); LISTEN/NOTIFY optional wake-up, never durability. Claim transaction READY->RUNNING increments attempt and monotonically increasing fence, sets owner, lease (default TTL30s), deadline and inserts attempt; commit BEFORE handler invocation. Heartbeat every10s guarded by current fence and deadline; extend to min(DB now+TTL, deadline). Lost lease or cancellation signals AbortSignal, discards result; graceful SIGTERM stops claims, drains within explicit deadline, aborts remainder and lets leases expire. Scheduler sweeps expired leases in bounded batches; classify failed attempt and schedule retry or terminal failure under same lock order.

At-least-once physical execution; a stale worker may be running simultaneously after expiration. One accepted internal outcome per attempt via fence, durable committed state with healthy DB; NOT exactly-once external effects. Stable provider idempotency key derived from tenant/run/node, identical across attempts (not fence). Fake provider test success->worker crash before DB completion->retry deduplication. For non-idempotent provider with ambiguous outcome, FAILED with REVIEW_REQUIRED error instead of automatic duplicate. External side effects cannot be undone by cancellation.

Retry capped exponential full jitter, persisted available_at, injected random/clock. Respect bounded Retry-After; only retry classified transient errors; never retry auth/validation/permanent errors. Cap attempts/deadline, no lease during delay. Redact stored diagnostic output. Handler contract receives typed input, tenant/run/task/attempt IDs, deadline, AbortSignal, stable idempotency key, scoped secret resolver and redacted logger; bounded JSON or typed error. Register only trusted versioned handlers; workers claim compatible versions.

### Durable timers and schedules

Scheduler replicas poll due schedules; unique (tenant,schedule,scheduled_at) record + run insertion + next cursor one transaction. Preserve due firing or bounded backlog when quota unavailable. Store cron/IANA timezone and UTC instants; explicit DST behavior, default FIRE_ONCE bounded misfire or SKIP; test both. Disable/update serialized with firing. **[added]** Overlap policy: SKIP (default) records a skipped firing while the previous run is open; ALLOW starts another. Reconciler scans expired leases, orphan graphs and counter drift; alert invariant errors, audited repair only. Test scheduler multi-replica, crash, downtime, DST and duplicates.

## 7. API, portal and security

/api/v1/tenants/:tenantId; authorize membership from verified identity, never trust arbitrary tenant header. OpenAPI from static schemas, RFC9457 Problem Details with stable error code/requestId, ISO UTC, bounded cursor pagination (created_at,id), max100 rows; 202 accepted run, 409 conflict, 429 Retry-After, 503 temporary unavailable. Idempotency-Key for starts/reruns. Validate all inputs incl filters and response shapes.

Minimum endpoints:
- workflows list/create; workflows/:id/draft GET/PATCH If-Match; /validate, /publish; /versions/:version.
- workflows/:id/runs POST (explicit version or resolve latest atomically); runs list/detail; runs/:id/tasks; tasks/:taskId/attempts.
- runs/:id/pause, /resume, /cancel, /rerun POST; authenticated and idempotent, audited.
- runs/:id/events?after=...; /events/stream SSE Last-Event-ID replay, heartbeat, bounded client buffers, poll fallback, full resync after cursor retention gap. Verify authorization on reconnect/expiry; secure cookie/same-origin route, no token query string.
- schedules CRUD enable/disable; membership, API tokens, audit. /health/live process only, /health/ready dependencies, protected /metrics. Typed SDK after contracts stable.

Dashboard: original developer console with workspace, workflow editor/DAG, versions, start form, run search/graph/timeline/attempts, controls, schedules, audit/access, queue/worker status. Real API data only; responsive, accessible keyboard/text state labels, loading/error/empty/offline, confirmation, SSE reconnect. No browser orchestration or NEXT_PUBLIC secrets. Generate client from OpenAPI.

### Security release gate

Threat model trust boundaries/STRIDE, abuse cases, residual risk. OIDC Authorization Code + PKCE/state/nonce, signature/issuer/audience/expiry; secure HttpOnly SameSite cookies, CSRF on cookie mutations, short sessions. Scoped high-entropy API tokens hashed, expiry/revoke, show plaintext once; roles owner/admin/editor/viewer + service principals. No anonymous execution; dev auth fixture impossible under production config. No homemade crypto/passwords.

Tenant predicates in every repo/query/join/event and composite FKs; RLS defense-in-depth using non-owner API role + transaction-local tenant context, FORCE RLS where appropriate. Worker/scheduler system access restricted to needed queue operations/repositories/procedures, no unrestricted bypass for API, no superuser runtime. Separate migration role. Test pool tenant context reset, missing context, privileged role access, IDOR and RLS.

Bound request/body/response/timeouts incl slow clients, per-IP ingress rate limits, cross-replica tenant quotas, TLS, exact CORS, CSP/security headers, parameterized SQL, validation; audit meaningful mutations. HTTP plugin egress allowlist, reject loopback/link-local/private/metadata/IPv6 encoded/mapped variants; validate/pin approved DNS IP for connection, disable or revalidate redirects, enforce network egress and time/size caps. No arbitrary shell/file/eval; external plugins disabled until security review. AI adapters enforce provider/cost/token bounds; treat outputs as untrusted, never execute. Secret references only; secret manager/mounted credentials, rotation, redact logs/events/errors, no secrets in Git/images/env examples. Retention/data deletion audit. Non-root containers, minimal image, resource limits, private DB/metrics; scan dependencies/images/SBOM/secrets. Test auth, tenant bleed, injection, XSS/CSRF, SSRF, token revoke/expiry, quotas, redaction.

## 8. Observability, operations and deployment

Structured redacted JSON logs; request/trace/run/task/attempt correlation. Low-cardinality metric labels (no tenant/run IDs): API rate/errors/p95, queue count/oldest age, claim latency, outcomes/retries, expired/stale leases, scheduler lag, workers, DB pool, CPU/RAM. OpenTelemetry through persisted context to actual trace backend. Grafana RED/USE panels and alerts: sustained dispatch >2s, oldest eligible >30s, scheduler stuck, retry/5xx spikes, pool >80%, backup lag. Test alerts.
Backpressure: bounded pools/queue/quota, fair claims, external concurrency and retry budgets, 429/503. Readiness checks DB/config; liveness independent; drain on shutdown; separate migration job.
Compose: Postgres, API, scheduler, scalable workers, web; optional monitoring profile, volumes, one-command boot/seed/down. Staging TLS/private DB/roles/secrets/backups/alerts. HA reference >=2 API/scheduler/workers across domains, managed HA Postgres/PITR, load balancer; demo isn't HA. No paid/public deploy without approval.
CI/CD immutable images, SBOM/scans, least privilege, staging smoke, promote same artifact. Expand-contract migrations under migration lock; old/new code/schema compatible, roll back app image not destructive schema. Encrypted off-host backup/WAL/PITR, isolated restore and run checks, measured RPO/RTO, async replication risk. Runbooks for outage, stuck task, DB pool, scaling, secret rotation, restore and rollback. Bounded audited terminal-row retention; protect active/referenced rows.

## 9. Testing and quality contract

- Unit: graph/property tests, transition matrix incl invalid transitions, retry clock/jitter, safe refs/validation, auth policy, plugin classification. Pure code uses injected clock/random; no external I/O.
- Real Postgres integration via Testcontainers/Compose: migrations, multi-client competing claim/complete/cancel, stale fence, lease loss, idempotency, retry/cron uniqueness, partial failure rollback, quotas/fairness, RLS/pool reuse. No mock DB/SQLite for concurrency claims.
- Contract: Fastify inject, OpenAPI/schema/client drift, error codes, compatibility.
- E2E Playwright: auth/tenant, create/publish/start, run timeline live/reconnect, retries/pause/cancel/rerun, viewer denied, UI error states/keyboard.
- Chaos: kill worker pre/post claim, during task, after provider success before commit, after commit before response; multi-scheduler, API/DB process restart, dropped connections/heartbeat, stale result, slow provider. Use durable fake idempotent provider. Assert no silent loss (intact DB), expected at-least-once behavior, no double internal terminal event. Deterministic barriers, bounded waits not arbitrary sleeps.
- Load: k6 API + deterministic task workloads; 1/2/4 workers, warm/cold, seeded history, throughput/p95/errors/lag/CPU/RAM/DB saturation, overloaded traffic backpressure, noisy tenant. Record workload/hardware/time/raw results and limitations. Explain measured bottlenecks; no fabricated claims.
- Security scanning + misuse tests, no real creds. >=85% domain branch coverage target; critical transitions/recovery tested regardless. No unexplained skips.

Create root scripts Phase 1: npm ci; npm run format:check; lint; typecheck; build; test:unit; test:integration; test:contract; test:e2e; test:chaos; test:load; db:migrate; dev:up; dev:down; demo:seed. Mark not-yet-implemented rather than pretend. CI PR fast checks + real DB + contract; staging/scheduled e2e/chaos; separate load job; no noisy shared-runner performance claims. Reviewed migrations/docs/lockfile and security gates before release.

## 10. Phased implementation roadmap (strict gates)

Each phase updates docs/progress.md, README and ADRs. Gate evidence required before owner approval to start next. **[changed]** One ordering exception: the read-only run timeline (backlog 5.1) is built after backlog 4.1-4.3, before the rest of Phase 4. This completes release R1; full Phase 4 and 5 gates still apply. Releases R1-R3 are defined in [product.md](product.md). No production TODOs in completed scope.

### Phase 0 — HLD, LLD, decisions (NO product code)
Deliver docs/product.md (actors/stories/requirements/non-goals/SLOs), architecture.md (C4 context/container/component, dataflow, deployment); low-level-design.md (ERD, API, state diagrams, sequence diagrams start/claim/complete/retry/cancel/recovery, lock order). ADRs: Node/Fastify, Postgres queue vs broker, leases/fence/at-least-once, tenant/auth, API/SSE, deployment/retention. For each: context, alternatives, choice, consequences, revisit trigger. Exact supported dependency ledger, threat model, capacity estimate, demo DAG/failure matrix, phased backlog.
**Gate:** owner approves HLD/LLD, stack support, scope, invariants, targets and risks. No scaffold until approved.

### Phase 1 — Reproducible foundation
Scaffold npm workspace, strict TS, lint/format, tests, package boundaries, validated config, pinned Compose/Postgres, roles/migration runner, example env, API health/process skeletons; structured logs/correlation/graceful shutdown, real DB test harness, CI/security scans. README clean setup.
**Gate:** clean clone npm ci -> lint/typecheck/build/unit/integration green; Compose up -> migrate -> ready -> down; transaction rollback proven, no secret leakage.

### Phase 2 — Domain and secure control API
Graph compiler, immutable versions/hash, transition funcs, validation/property tests. Tenant/membership/OIDC/dev-only fixture, RBAC/API tokens, RLS, migrations; draft/version endpoints with revisions, OpenAPI/errors/audit. Start-run transaction materializes graph, idempotency, quotas/events; no external task effects.
**Gate:** cycle/limit/ref rejected; immutable version; competing drafts protected; 2 tenants isolated incl DB test; concurrent idempotent start returns one run; failed transaction leaves no partial graph.

### Phase 3 — Distributed execution (critical)
Separate scheduler/worker processes, bounded claim/lease/heartbeat/fence, attempts and guarded completion, fan-out/fan-in readiness and durable counters/history. Trusted deterministic task plugins; expired lease reconciliation; task/attempt/event queries.
**Gate:** >=2 real workers execute sample DAG; fan-in waits; no duplicate accepted completion; kill worker midway/restart -> recovered work finishes and stale completion rejected; no lost accepted run under tested crashes, intact DB. **[added]** Basic metrics and a short load check record tenant lock wait, claim latency and throughput with hardware details. Record evidence.

### Phase 4 — Reliability and orchestration controls
Retry/backoff/deadlines/classification/exhaustion, dead-task view, skip propagation; pause/resume/cancel/rerun, fair quotas/backpressure and drain. Cron timezone/misfire with unique firing. Fake idempotent provider; real HTTP/AI only after egress/budget review. Ambiguous external outcomes fail for operator review.
**Gate:** 2 schedulers one firing; cancel vs claim/finish linearizes; retry survives crash; pause prevents claims; exhausted failures skip children; noisy neighbor bounded; crash after fake provider side effect before DB commit deduped. Non-idempotent risk documented.

### Phase 5 — Full-stack developer portal
Next.js real API and generated types, login/workspace, workflow editor/DAG, version history, start input, run graph/tasks/timeline, controls/schedules/audit. Authenticated SSE replay, bounded buffers and polling fallback. Original accessible responsive UI.
**Gate:** Playwright user creates->publishes->executes->monitors live->reconnects->reruns/cancels, sees failures and attempts; viewer cannot mutate/other tenant denied; loading/error/keyboard/mobile checked. No pretend metrics.

### Phase 6 — Security, observability, hardening
Threat model mitigations, secrets/auth fail-closed, ingress/egress, slow request/size limits, quota/rate-limit/security tests; scan vulnerabilities/SBOM/images. OTel correlation/traces, Prometheus LTS/Grafana dashboards/alerts, retention, runbooks, health/drain.
**Gate:** applicable security tests green, no unresolved exploitable high/critical issue, alert fires on injected failure and trace visible, no secrets in logs, graceful drain works. No public exposure before this.

### Phase 7 — CI/CD, staging, migration safety and DR
Pinned non-root images, deploy scripts/pipeline, HTTPS/private network, secret manager/roles, backup config, migration job, HA design and cost notes. Test previous-version schema compatibility, rolling deploy/rollback and isolated restore; owner approval before paid resources/public deployment.
**Gate:** staging or representative local deployment reproducible; smoke, migration, rollback/restore tested, actual topology and measured RPO/RTO or blockers documented. Do not label single host HA.

### Phase 8 — Benchmark, chaos and scaling
Run fixed-hardware 1/2/4 worker comparison, API load, lag/resource metrics, EXPLAIN, tune measured bottlenecks. Failure matrix with restart/lease/DB/provider/noisy neighbor; publish scripts, inputs, results/plots, hardware, limits, trade-offs and targets vs measured.
Optional broker ADR only if evidence warrants it and support approved: RabbitMQ durable quorum queues on real 3-node topology, transactionally persist outbox, publish-confirm relay (duplicates possible), idempotent consumer/inbox, ack AFTER guarded commit, bounded retry/DLQ, reconciliation; Postgres remains source of truth. No unsafe dual write. Compare same workload before/after. Redis not correctness layer.
**Gate:** reproducible report and real failure results; identify plateau, SLO deficits and remediation; fix critical regression; optional broker isn't required.

### Phase 9 — Release, portfolio, maintenance
README quickstart, real screenshots, architecture/ERD and sequence diagrams, ADRs, OpenAPI, tests, honest guarantee and limitations, threat model, runbooks and benchmarks. License with owner approval. Demo: publish fan-out DAG->scale workers->kill one->lease recovery/retry->complete->timeline/metrics/trace->tenant isolation->benchmark comparison. Recruiter talking points: queue selection, fencing, at-least-once, failure ambiguity, quotas, scaling, DB bottlenecks, security/restore and decisions revised by evidence.
**Gate:** clean-clone demo and all required checks pass; docs and numbers real, known limits and dependency upgrade schedule. Release-tag after owner approval; don't claim compliance, production users or deployed HA without proof.

## 11. Definition of done

Acceptance tests passed, migrations/rollback considered, failure and security paths tested, code/API/docs consistent, telemetry meaningful, exact secure supported dependencies locked, no hidden blockers. This is a production-oriented reference implementation; workload, deployment, security and compliance requirements determine actual production suitability.
