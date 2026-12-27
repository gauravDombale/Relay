# ADR 0002: PostgreSQL as the queue

Status: Accepted · 2026-12-27

## Context
Finishing a task must record its result, ready its children and make them claimable. If the queue is a separate system, a crash between the two writes loses or duplicates work.

## Alternatives
- **RabbitMQ:** mature delivery and routing, but needs an outbox, a relay, consumer deduplication and reconciliation. Postgres would still hold the truth.
- **Redis:** fast, but durability depends on configuration and it has the same dual-write problem.
- **Kafka:** built for ordered logs; per-task acknowledgement, delay and priority are awkward.

## Decision
The `task_runs` table is the queue. Workers claim rows using short locks. `LISTEN/NOTIFY` may later wake idle workers, but polling remains the guarantee.

## Consequences
- State and dispatch commit together, so there is no outbox in v1.
- One system to run, back up and restore.
- Polling adds load and up to 2 s of idle delay.
- Throughput is bounded by one Postgres primary. Dead rows need vacuum attention.

## Revisit when
Phase 8 shows that dispatch, rather than task writes, is the bottleneck, and that a broker would help the same workload. A broker does not remove the per-transition database write.
