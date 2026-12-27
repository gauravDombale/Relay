# ADR 0003: Leases, fencing and at-least-once execution

Status: Accepted · 2026-12-27

## Context
A worker can crash, stall or lose its network. The engine cannot tell these apart. It must recover the task without letting a late result overwrite newer state.

## Alternatives
- **Hold a database lock while the task runs:** crash detection is automatic, but it needs a long transaction and a connection per task.
- **Lease without a fence:** simple, but a stalled worker can wake and overwrite the new attempt's result.
- **Exactly-once execution:** not achievable for external effects without the provider's cooperation.

## Decision
- A claim sets a 30 s lease, extended by a heartbeat every 10 s, never beyond the attempt deadline.
- Each claim increments the task's `fence`. Every heartbeat and completion must present the current fence and an unexpired lease.
- All time comparisons use the database's `clock_timestamp()`. `now()` is fixed at transaction start, so after a lock wait it could accept an expired lease.
- Each handler declares an **effect class**, stored with the workflow version:

| Class | Meaning | After a lost lease or timeout |
|---|---|---|
| `PURE` | No external effect | Retry |
| `IDEMPOTENT` | Provider deduplicates on our key | Retry with the same key |
| `NON_IDEMPOTENT` | A repeat may duplicate the effect | `FAILED` with `REVIEW_REQUIRED` |

- The provider key is derived from tenant, run and node, so it is the same for every attempt.
- A `NON_IDEMPOTENT` handler may be retried only if it reports a typed error stating that the effect was not performed.

## Consequences
- A finished result that arrives after its lease expired is discarded, even if nobody has reclaimed the task yet. This wastes some work but keeps one simple rule.
- Two workers can run the same task briefly. Handlers must tolerate this.
- `NON_IDEMPOTENT` tasks need an operator after a crash, even if the handler never reached the provider.
- The provider's own deduplication window limits how long the `IDEMPOTENT` guarantee holds.

## Revisit when
Heartbeat writes become a measurable share of load, or handlers regularly need more than 15 minutes.
