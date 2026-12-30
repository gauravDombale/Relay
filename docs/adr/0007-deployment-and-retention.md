# ADR 0007: Deployment and retention

Status: Accepted · 2026-12-27

## Context
The project must run on one laptop, support a credible HA design, and keep the database from growing without limit. At the peak target rate, 30 days of history would be about 648 million tasks, which one modest database should not be expected to hold.

## Alternatives
- **Kubernetes:** realistic for large deployments, but adds work without helping correctness.
- **Partition tables immediately:** cheap deletion, but complicates foreign keys and uniqueness before there is evidence of need.
- **Keep everything:** no purge logic, but unbounded cost.

## Decision
- Docker Compose locally. One image per role, run as non-root, pinned by digest. Migrations run as a separate job.
- The peak rate is a **10-minute burst** target. Retention is sized for a separate steady-state rate ([capacity model](../performance/capacity-model.md)).
- Completed runs are deleted after 30 days in small batches, with their tasks, attempts and events. Active runs and referenced workflow versions are never deleted.
- Idempotency keys expire after 24 hours. Audit events are kept for 365 days (accepted on 2026-12-30; built this way in slice 6.2, and both times can be set).
- Migrations follow expand-then-contract, so the previous application version keeps working during a rollout. Rollback means redeploying the previous image, not reversing the schema.
- Backups use base backups plus WAL archiving, encrypted and stored off-host. A restore counts only after it has been performed and measured.

## Consequences
- A single host is not highly available, and will not be described as such.
- Batched deletes create vacuum work.
- After 24 hours, a repeated idempotency key starts a new run.

## Revisit when
Purging falls behind, `run_events` exceeds about 100 million rows, or a real deployment target is chosen.
