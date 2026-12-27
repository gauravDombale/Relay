# ADR 0005: Tenancy, authentication and row-level security

Status: Accepted · 2026-12-27

## Context
All tenants share one database. A single missing `WHERE tenant_id` must not leak data. Workers and schedulers need to work across tenants without gaining unrestricted access.

## Alternatives
- **Database or schema per tenant:** strong isolation, but heavy migrations and no shared queue.
- **Application checks only:** one mistake exposes data.
- **`BYPASSRLS` for workers:** simple, but a compromised worker could read everything.

## Decision
**Isolation in three layers**
1. Membership is checked for the tenant in the URL, from the verified identity.
2. Every key and foreign key includes `tenant_id`, so rows cannot be linked across tenants.
3. RLS is enabled and forced. The API role sees only the tenant set by `set_config('app.tenant_id', $1, true)` inside the transaction. With no tenant set, it sees nothing.

**Database roles**

| Role | Access |
|---|---|
| `relay_migrator` | Owns the schema; used only by the migration job |
| `relay_api` | Table access under RLS; no bypass |
| `relay_worker` | `EXECUTE` on claim, heartbeat, load-input and complete functions; no table access |
| `relay_scheduler` | `EXECUTE` on sweep, promote, fire, reconcile and retention functions; no table access |
| `relay_engine` | Cannot log in; owns those functions, with explicit RLS policies rather than `BYPASSRLS` |

Engine functions are `SECURITY DEFINER` with a fixed `search_path`, and `EXECUTE` is revoked from `PUBLIC`. Functions called by the API are `SECURITY INVOKER`, so RLS still applies.

**Authentication**
- People sign in with OIDC Authorization Code + PKCE. The API performs the login and keeps server-side sessions, referenced by an `HttpOnly`, `Secure`, `SameSite=Lax` cookie. Cookie-authenticated mutations also require a CSRF token.
- The code is provider-neutral. **Keycloak** is the local provider.
- A development-only login fixture is refused at startup when `NODE_ENV=production`, and is excluded from the production image.
- API tokens contain 256 random bits, are stored as SHA-256 hashes, and are shown once. A fast hash is sufficient because the tokens are not guessable.

**Roles**

| Action | viewer | editor | admin | owner |
|---|---|---|---|---|
| Read workflows, runs, events | ✓ | ✓ | ✓ | ✓ |
| Draft, publish, start, control runs | | ✓ | ✓ | ✓ |
| Schedules, resolve ambiguous outcomes, audit log | | | ✓ | ✓ |
| Members, tokens, limits | | | | ✓ |

Service principals receive explicit scopes instead of a role.

## Consequences
- RLS adds a small query cost, to be checked with `EXPLAIN`.
- A compromised worker can still claim work from any tenant, but cannot browse tables.
- Pool reuse and missing-context behaviour need dedicated tests.

## Revisit when
A tenant needs physical isolation or its own encryption keys.
