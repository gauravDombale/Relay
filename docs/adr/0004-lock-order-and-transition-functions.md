# ADR 0004: Lock order and single-call transition functions

Status: Accepted · 2026-12-27

## Context
The specification requires every claim, completion, control and recovery to lock the tenant row first. This makes quotas exact and deadlocks avoidable, but it serializes each tenant.

If one tenant generates the full target load, that row is locked about 383 times per second: 250 completions, 50 starts and about 83 claim batches of three. Each lock may be held for about 2.6 ms on average, **including the commit**.

[Measured on the development machine](../performance/tenant-lock-spike/README.md), with one tenant and 20 clients:

| Approach | Transactions/s |
|---|---|
| Tenant lock first, 0.5 ms round trip per statement | 187 |
| Tenant lock last, same round trips | 1,266 |
| Tenant lock first, one function call | 5,909 |
| Tenant lock last, one function call | 6,856 |
| Tenant lock first, five completions per call | 4,905 (about 24,500 completions/s) |

The first approach misses the requirement. Removing round trips matters far more than changing the lock order.

## Alternatives
- **Lock the tenant last:** shorter hold, but quota failures appear only after the work is done. The gain is small once round trips are gone.
- **No tenant lock; count active tasks when claiming:** concurrent claims can exceed the quota.
- **Sharded counters per tenant:** scales further, but limits become approximate and harder to reconcile.

## Decision
1. Keep the required order. The full order is:

   `idempotency key → schedule → tenant_runtime → run → tasks by id → attempts, events`

2. Every transition runs as **one PL/pgSQL function call**. The tenant lock is never held across a client round trip.
3. A claim transaction serves one tenant, so no transaction locks two tenants.
4. Graph compilation, hashing and retry delay are computed in TypeScript beforehand and passed as parameters.
5. A heartbeat locks only its own task row and nothing else, so it cannot form a deadlock cycle.
6. Deadlock and serialization errors retry up to three times with jitter.

## Consequences
- Some transition logic lives in SQL. The TypeScript transition table stays the specification, checked by a generated parity test.
- Functions are versioned through migrations and must stay compatible with the previous application version.
- The lock is held through commit, so slow storage lowers the ceiling. At 3 ms per commit the limit is roughly 330 transactions/s, below the requirement. Batched completion is the prepared response.

## Revisit when
The Phase 3 load check shows tenant lock waits above 20% of completion latency, or one tenant needs more than the measured ceiling.
