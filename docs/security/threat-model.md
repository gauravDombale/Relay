# Threat model

Status: **Approved 2026-12-27.** Controls marked Phase 1 or 2 are implemented and tested; the rest are planned. Reviewed at the Phase 2 gate; review again at the Phase 4 and 6 gates.

## Assets

Tenant workflows and payloads, credentials and sessions, provider secrets, audit history, and the integrity of run state.

## Trust boundaries

```mermaid
flowchart LR
  U[Browser / client: untrusted] ==>|1| P[Proxy + API]
  P ==>|2| D[(Postgres)]
  W[Worker] ==>|3| D
  W ==>|4| X[External providers: untrusted]
  I[Identity provider: trusted issuer] ==>|5| P
  C[CI and registries] ==>|6| R[Images]
```

## Threats

| Type | Threat | Planned control | Test | Phase |
|---|---|---|---|---|
| Spoofing | Forged or replayed login | PKCE, state, nonce; check signature, issuer, audience, expiry | Tampered token cases | 2 |
| Spoofing | Stolen API token | Hashed, scoped, expiring, revocable; shown once | Revoked and expired tokens | 2 |
| Spoofing | Development login used in production | Startup refusal; excluded from the image | Production-config start test | 2 |
| Tampering | A stale worker overwrites state | Fence, lease and state checks in the database | Stale completion | 3 |
| Tampering | CSRF on session cookies | `SameSite`, CSRF token, exact origin check | Cross-site request | 2, 5 |
| Tampering | SQL injection | Parameters only; no dynamic SQL from input | Lint and hostile inputs | 2 |
| Tampering | Prototype pollution through references | Own-property lookup; blocked segments | Property tests | 2 |
| Repudiation | A user denies an action | Audit event in the same transaction | Audit coverage test | 2 |
| Repudiation | History disappears and nobody knows why | Only the scheduler removes it, through functions that check each age; every step leaves an audit event with the IDs of the runs | Each age boundary, a wrong list of runs, and the audit entry | 6 |
| Repudiation | Someone without the authority vouches for an effect that nobody checked | Only admins and owners may acknowledge one, checked in the application and again in the transaction; the audit log names them | Editor and token are refused, and the refusal is recorded | 5 |
| Information disclosure | Cross-tenant access | Membership check, composite keys, forced RLS; 404 for foreign IDs | Two-tenant suite, direct database tests | 2 |
| Information disclosure | Tenant context leaks through the pool | Transaction-local setting | Pool reuse test | 2 |
| Information disclosure | Secrets in logs, events or errors | References only; redaction before storage | Canary secret scan | 1, 6 |
| Information disclosure | Traces carry inputs, secrets or messages to another system | Only IDs, names and codes are recorded, never text from users, handlers or providers; the address of the collector must use HTTPS in production | Planted values are searched in everything a collector received | 6 |
| Tampering | A caller joins the trace of others, or has everything recorded | `traceparent` from outside is ignored; the stored one is checked by the database | A made-up header, and invalid contexts | 6 |
| Denial of service | A slow collector fills the memory or holds up a shutdown | At most 4,096 spans wait; time limits for sending and for the end | A collector that never answers | 6 |
| Information disclosure | Metrics or dashboards show the load or the names of tenants | No label holds an ID; the API offers its metrics on a second port that is not published; Grafana needs a password, and both pages are published on this computer only | Metrics are searched for a planted ID; Grafana refuses a visitor | 6 |
| Information disclosure | XSS through names, reasons, events or task output | Escaped rendering, a strict CSP with a new nonce per page, no raw HTML | Hostile text in a real browser. Task output is not shown yet | 5 |
| Information disclosure | A new token's secret stays in the browser | Shown once, kept only in the memory of the page, never in its address or storage | Page and storage are searched after it was put away | 5 |
| Information disclosure | Adding a member reveals who has an account | Members are added by user ID, which cannot be guessed; there is no search by name or address | Unknown ID in a real browser | 5 |
| Spoofing | A link to the sign-in page leads to a copy of Relay afterwards | Only an address below `/t/` on the same website is accepted, read the way a browser reads it | Unit tests with made-up addresses, and a real browser | 5 |
| Information disclosure | The console shows data its user may not see | It decides nothing: every read goes through the API with the user's session | Stranger and signed-out browser tests | 5 |
| Denial of service | Tiny-chunk request bodies ([GHSA-5jx6-q7gq-p2vm](https://github.com/fastify/fastify/security/advisories/GHSA-5jx6-q7gq-p2vm)) | Fastify ≥ 5.12.9, nonzero `requestTimeout`, low `bodyLimit`; the console has the same time limit | Slow and oversized bodies, directly and through the console | 1, 6 |
| Denial of service | One address floods the API or the sign-in | Limits per address and minute, before the database is asked; floods are counted and logged once a minute ([ADR 0011](../adr/0011-request-limits-per-address.md)) | One address is refused while others are served | 6 |
| Spoofing | A caller invents its address to avoid a limit, or to have someone else blocked | `x-forwarded-for` counts only from configured proxies; the console replaces it with the connected address | Made-up addresses, directly and through the built console | 6 |
| Denial of service | One tenant floods the queue | Atomic quotas, limits per run and task type, fair claims, 429; 503 when the whole system is behind | Noisy-neighbour test | 2, 4 |
| Denial of service | Large graphs or payloads | Limits checked before expensive work | Boundary tests | 2 |
| Denial of service | Too many event streams, or clients that take nothing | 5 per person and 100 per replica; one batch of 256 events and small buffers per client, then a disconnect; few reads at the same time | Simultaneous requests, early disconnects and a client that never reads | 5 |
| Information disclosure | A stream outlives a session, a token or a membership | All three are checked again every 60 s | Each one withdrawn while a stream is open | 5 |
| Elevation | SSRF through an HTTP handler | Allowlist, resolved IP pinning, private-range rejection, redirect revalidation | Encoded and mapped addresses, DNS rebinding | 4, 6 |
| Elevation | `SECURITY DEFINER` abuse | Fixed `search_path`, `EXECUTE` revoked from `PUBLIC`, non-login owner | Role privilege tests | 2, 3 |
| Elevation | A viewer performs changes | Policy checked in the application layer | Role × endpoint matrix | 2 |
| Elevation | Compromised dependency or CI action | Lockfile, pinned SHAs and digests, install scripts disabled, scans | CI checks | 1 |

## Abuse cases

1. An editor sends another tenant's workflow ID in their own tenant's URL. Expected: 404 and a request log entry. There is no audit entry, because Relay cannot tell a foreign ID from one that never existed without looking outside the tenant.
2. A client reuses an idempotency key with a different body. Expected: 409 and no new run.
3. A tenant creates thousands of paused runs to slow claims for others. Expected: paused tasks are outside the ready index, and open runs are capped.
4. A handler returns text designed to look like instructions or markup. Expected: treated as data only.

## Residual risks

| Risk | Why it remains |
|---|---|
| Many addresses together can flood the API, and each replica allows the full number | The counts are in the memory of each process. A public service needs protection in front of it |
| People behind one shared address share one limit | The address is all that is known before sign-in. The limit is far above what a person needs |
| A tenant that reaches its storage limit cannot free space at once, except by making drafts smaller | Runs are removed 30 days after they ended. An operator can raise the limit in the database |
| Every tenant sees the workers: their random IDs, places, task types and times | Workers are shared. The number of tasks shown is only that of the reader's own tenant, so the load of others stays hidden |
| A compromised worker can claim and read work from any tenant | Workers are shared. It cannot browse tables. Dedicated worker pools are a later option |
| Someone whose access ended may receive events for up to 60 s more | Checking before every event would cost a query each. Streams carry no task inputs or outputs |
| The console itself does not limit how many of its pages are requested | Pages are small and read nothing from the database. Everything that does passes the API's limits |
| The demo provider is in every build | It has no external effect, stores only hashes of requests, and only workers can call it |
| The collector learns IDs of tenants, runs, workers and requests, names of tasks and handlers, and when they ran | That is what a trace is for. It belongs in the same trusted network as the logs |
| Prometheus, Tempo and the collector ask for no password | Prometheus is published on this computer only, and the others not at all. Any program in their network can read the numbers and send made-up traces. A real deployment must keep that network private |
| The newest images of Grafana, Tempo and Prometheus contain libraries with known problems | Their vendors have not released an update yet. The programs are optional and published on this computer only. Scan them again before any deployment: `scripts/scan.sh image <name>` |
| Registered handlers are fully trusted code | No sandbox in v1; only reviewed handlers are registered |
| Database administrators can read payloads | No per-tenant encryption in v1 |
| An `IDEMPOTENT` handler may be declared wrongly | Requires review and a provider test per handler |
