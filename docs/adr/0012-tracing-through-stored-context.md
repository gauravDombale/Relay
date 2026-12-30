# ADR 0012: Tracing through stored context, with a small part of OpenTelemetry

Status: Proposed · 2026-12-30 · For review at the Phase 6 gate

## Context
A run starts in one process, waits in a table and is finished by others, perhaps hours later or after one of them died. The specification asks for one trace across all of that, and for the same IDs in the logs. The usual way is to pass the trace along with a call, but in Relay there is no call: the queue is the database.

The approved list names `@opentelemetry/sdk-node`. It installs 68 packages, among them gRPC, a package with an install script, and exporters that Relay does not use. It also changes other libraries while they load.

## Alternatives
- **`sdk-node` with automatic instrumentation:** a span for each query without own code. It records addresses and statements by default, and its many parts need review with every update.
- **Our own exporter:** no dependency, but then we maintain a copy of a protocol.
- **One long span per run:** it would have to stay open in some process, and would be lost with it.

## Decision
- Each run stores the W3C `traceparent` of the request or schedule that started it, in `workflow_runs.trace_context`. Every attempt continues from there. A rerun gets a trace of its own.
- A lost worker cannot report its attempt, so the scheduler does when it recovers the attempt.
- A `traceparent` from outside is ignored.
- Spans carry IDs, names and result codes. Never inputs, outputs, messages, addresses or statements.
- Relay uses four packages: `@opentelemetry/api`, `sdk-trace`, `resources` and `exporter-trace-otlp-http`. They bring 10 packages in total and no install script. **`sdk-trace` and `resources` were not named on the approved list.** They are parts of the approved exporter, which needs them anyway.
- Only the `telemetry` package knows these libraries.
- Spans are sent in the background. At most 4,096 wait in memory; more are dropped and counted.

## Consequences
- Tracing decides nothing. Without a collector, or with one that hangs, runs are not affected, and the IDs are still in the logs.
- There are no spans for database statements. A slow request shows as slow, but not why.
- One more column per run, and one more read by primary key per claimed task.
- Three clocks meet in one trace: those of the API, the workers and the database. Small differences can make an attempt seem to begin before its request.
- The SDK changes its interface even in minor versions. Updates need a look at one file.

## Revisit when
Spans for database statements are needed to find a real problem, or the collector is outside our own network.
