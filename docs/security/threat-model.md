# Threat model

Status: **Approved 2026-12-27.** Last reviewed on 2027-01-01, for the Phase 7 gate: each row was compared with the code and its test. Every control below is built and tested, except the one against SSRF: Relay has no handler that sends requests, so that row is a condition for adding one. Relay is still reachable on one computer only. Review this again before that changes.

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

| Type | Threat | Control | Test | Phase |
|---|---|---|---|---|
| Spoofing | Forged or replayed login | PKCE, state, nonce; check signature, issuer, audience, expiry | Tampered token cases | 2 |
| Spoofing | Stolen API token | Hashed, scoped, expiring, revocable; shown once | Revoked and expired tokens | 2 |
| Spoofing | Development login used in production | Startup refusal; excluded from the image | Production-config start test | 2 |
| Tampering | A stale worker overwrites state | Fence, lease and state checks in the database | Stale completion | 3 |
| Tampering | CSRF on session cookies | `SameSite`, CSRF token, exact origin check | Cross-site request | 2, 5 |
| Tampering | SQL injection | Parameters only; no dynamic SQL from input | A unit test refuses any statement with something other than a known constant in its text; 9 hostile texts in every place of every route that takes text | 2, 6 |
| Tampering | Prototype pollution through references | Own-property lookup; blocked segments | Property tests | 2 |
| Repudiation | A user denies an action | Audit event in the same transaction | Every route that changes something is used once, and must leave one entry with its user; a new route without an entry fails the test | 2, 7 |
| Repudiation | History disappears and nobody knows why | Only the scheduler removes it, through functions that check each age; every step leaves an audit event with the IDs of the runs | Each age boundary, a wrong list of runs, and the audit entry | 6 |
| Repudiation | Someone without the authority vouches for an effect that nobody checked | Only admins and owners may acknowledge one, checked in the application and again in the transaction; the audit log names them | Editor and token are refused, and the refusal is recorded | 5 |
| Information disclosure | Cross-tenant access | Membership check, composite keys, forced RLS; 404 for foreign IDs | Two-tenant suite, direct database tests | 2 |
| Information disclosure | Tenant context leaks through the pool | Transaction-local setting | Pool reuse test | 2 |
| Information disclosure | Secrets in logs, events or errors | Credentials come from files and are never written; errors are logged without the values of a row; inputs are stored only where their owner can see them | More than 25 made-up credentials and texts are searched in the logs, metrics and traces of the real programs, in PostgreSQL's log and in every column, after many kinds of errors. `scripts/scan.sh stack` searches the logs, settings and image layers of a real stack for its own passwords | 1, 6 |
| Denial of service | Text that the database cannot store, such as half a character, causes errors that look like faults and raise alerts | Refused with 400 before anything is done | The same hostile texts: no answer may be 500 or above | 6 |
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
| Spoofing | A caller invents its address to avoid a limit, or to have someone else blocked | `x-forwarded-for` counts only from configured proxies; the console replaces it with the connected address, or with what a proxy named in its settings reports | Made-up addresses, directly, through the built console and through staging's proxy | 6, 7 |
| Denial of service | One tenant floods the queue | Atomic quotas, limits per run and task type, fair claims, 429; 503 when the whole system is behind | Noisy-neighbour test | 2, 4 |
| Denial of service | Large graphs or payloads | Limits checked before expensive work | Boundary tests | 2 |
| Denial of service | Too many event streams, or clients that take nothing | 5 per person and 100 per replica; one batch of 256 events and small buffers per client, then a disconnect; few reads at the same time | Simultaneous requests, early disconnects and a client that never reads | 5 |
| Information disclosure | A stream outlives a session, a token or a membership | All three are checked again every 60 s | Each one withdrawn while a stream is open | 5 |
| Elevation | SSRF through an HTTP handler | **Not built, because no handler sends requests.** In the local stack, workers and schedulers have no way to the internet. A handler that sends requests needs an allowlist, a fixed resolved address, no private ranges and a check of each redirect | Needed with the first such handler: encoded and mapped addresses, DNS rebinding | With the handler |
| Elevation | `SECURITY DEFINER` abuse | Fixed `search_path`, `EXECUTE` revoked from `PUBLIC`, non-login owner | Role privilege tests | 2, 3 |
| Elevation | A viewer performs changes | Policy checked in the application layer | Every route with every role and with a token of every permission; a route without an entry in the table fails the test | 2, 6 |
| Information disclosure | Somebody on the network reads or changes traffic | HTTPS in front, TLS 1.3 to the database with a checked certificate; production settings refuse anything less | Staging: a request and a database connection without encryption, an old protocol, and a wrong certificate | 7 |
| Information disclosure | Somebody copies the backups, which hold the data of every tenant | AES-256 by pgBackRest. The key is a file of its own, outside the backups, images, logs and settings | Restore: planted text and the key are searched in all of them; a wrong key is refused | 7 |
| Tampering | A backup is changed or removed without anybody noticing | Checksums, and a check every hour that also finds gaps and missing backups; an alert | Restore: six kinds of damage, each found | 7 |
| Repudiation, tampering | After a restore, access that was withdrawn is back, or a charge runs twice | All sessions end; runs with such a task wait for a person; the runbook names what to repeat | Integration and restore tests | 7 |
| Elevation | A program that was taken over looks for a way out or further in | Separate networks without internet access; Relay's own programs also have no root, no rights, no writable files and no shell. The images of the database, the backups and the sign-in provider do have a shell | Staging: every program tries the internet, the sign-in provider and the database | 7 |
| Information disclosure | The passwords of the database roles end up in PostgreSQL's log while they are created | The script turns that off, or refuses to start where it may not | Integration: an administrator who is not a superuser, with and without the right settings | 7 |
| Tampering | An image is replaced between its build and its start, or contains something that nobody committed | Built from a commit; a release file names each image by its content; a check refuses any other | Swapped images, a planted login, shell and root user, and an uncommitted file | 7 |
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
| The newest images of Grafana, Tempo and Prometheus contain libraries with known problems | Their vendors have not released an update yet. The one critical entry and most of the high ones are in system packages of Grafana's image: zlib, curl and OpenSSL, which its programs do not use, and BusyBox, which only runs the start script and the health check. The others can make a program slow or end it, but only for someone who reaches it, and all three are optional and published on this computer only. Scan them again before any deployment: `scripts/scan.sh image <name>` |
| The images of Relay and PostgreSQL contain Debian packages with known problems and no fix yet | Relay's five high entries need something that its programs do not do, for example a certificate check that accepts errors. PostgreSQL's three critical ones are in Perl, which the server does not load, and in reading XML, which Relay never asks for. Its high ones were not examined one by one. CI fails as soon as a fix for a high or critical entry exists |
| A release file is not signed | Someone who can change both the images and the file on the same computer can replace both. The check of the contents still refuses a login, a shell or root. Signing makes sense together with a registry |
| An API that stops refuses new connections at once | Requests it already has are answered. An upgrade first sends new ones to the new release, so nobody notices. If the only API crashes or is restarted, a client has to repeat its request; with the same key that is safe |
| Whoever controls the computer of the database can read and delete all backups | The key must be there to make them. Backups elsewhere that the computer can only add to would prevent the deletion; that needs storage and a decision |
| The backup program is an administrator of the database | It needs that to make backups, and reaches the database through a socket without a password. So it has no network, and no other program has that socket |
| The certificate of staging's database ends in December 2028, and nothing warns about it | Programs would then refuse to connect, which is safe but stops Relay. The [runbook](../runbooks/upgrade.md) says how to see the date |
| Alerts are sent to nobody | They are only shown, and only in the development stack. So an attack or a failure is seen when somebody looks. The owner decides who is told, and how |
| The backups lie on the same computer, and the key has one copy unless the owner makes another | Staging holds no real data. This protects against a lost database, not a lost computer |
| API tokens and roles that were withdrawn in the last minutes before a loss are back after a restore | Nobody can know them. The restore says from which moment, and the runbook asks to repeat what was withdrawn |
| Registered handlers are fully trusted code | No sandbox in v1; only reviewed handlers are registered |
| Database administrators can read payloads | No per-tenant encryption in v1 |
| An `IDEMPOTENT` handler may be declared wrongly | Requires review and a provider test per handler |
