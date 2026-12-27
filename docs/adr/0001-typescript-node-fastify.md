# ADR 0001: TypeScript on Node 26 with Fastify

Status: Accepted · 2026-12-27

## Context
The owner requires a TypeScript/Node stack without Java or .NET. The engine is I/O-bound: most time is spent waiting for Postgres or a provider. Versions must be supported and mutually compatible.

## Alternatives
- **Go:** strong concurrency and small images, but outside the mandated stack.
- **NestJS:** more structure, but hides the transaction and wiring decisions this project should show.
- **TypeScript 7.1 (latest):** a faster native compiler, but `typescript-eslint` 8.77.0 accepts only versions below 6.1.
- **TypeScript 5.x:** accepted by every tool, but an older line than needed.

## Decision
Node 26 LTS, Fastify 5.12.10, and TypeScript **6.0.3** until `typescript-eslint` supports 7.x. Exact pins are in the [dependency ledger](../dependencies.md).

`openapi-typescript` 7.13.0 declares support for TypeScript 5 only. An npm `overrides` entry lets it use 6.0.3; the ledger records the compatibility check.

## Consequences
- One language covers the API, engine, workers and console.
- CPU-heavy handlers would block the event loop and heartbeats. They need `worker_threads` and a separate ADR.
- Fastify's `requestTimeout` defaults to 0. It must be set explicitly, along with a low `bodyLimit`.

## Revisit when
`typescript-eslint` supports TypeScript 7, Fastify 6 becomes stable, or Node 26 enters maintenance (2027-10-20).
