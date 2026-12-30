# ADR 0011: Request limits per address, counted in each API process

Status: Accepted · 2026-12-30 · Refines [ADR 0010](0010-console-as-same-origin-proxy.md)

## Context
Until now anyone who reached Relay could send any number of requests and sign-in attempts. The specification asks for limits per address at the entrance, and for quotas per tenant that hold across replicas. The quotas exist: PostgreSQL enforces them exactly. The entrance has two problems of its own:

- Counting must cost less than the request it refuses.
- Browsers reach the API through the console, so the API sees one address for all of them. The console's framework passes on `x-forwarded-for` as the visitor wrote it. A limit built on that could be avoided by sending a new made-up address each time.

## Alternatives
- **Count in PostgreSQL:** exact for all replicas, but a flood would then become a flood of writes to the database that the limit should protect.
- **Count in Redis:** the usual answer, but a new service, which needs measured need and approval.
- **Limit in a separate proxy:** the right place in front of a public service. The local stack has none, and Phase 7 decides about one.

## Decision
- `@fastify/rate-limit`, from the approved list, counts in the memory of each API process. Defaults: 6,000 requests and 60 sign-in requests per address and minute. Both can be changed but not switched off. An IPv6 customer counts as one /64 network.
- The counts are not state in the sense of the first invariant. Losing them only starts a new minute.
- The API believes `x-forwarded-for` only from the addresses in `TRUSTED_PROXIES`. The default is nobody. Ranges larger than an IPv4 /8 or an IPv6 /16 are refused at the start.
- The console replaces `x-forwarded-for` with the address that is really connected, before its framework sees the request. Since slice 7.2 it can name proxies of its own in `TRUSTED_PROXIES`. From those it takes the last entry, which the proxy added; everything before it came from the visitor.
- In the local stack, console and API share a network of their own with fixed addresses. The console left the network of the database.

## Consequences
- With two API replicas, an address may send twice as much. The quotas of a tenant stay exact.
- A new minute starts a new count, so up to twice the limit can arrive around that moment.
- People behind one shared address share one limit. In the local stack everyone does, because Docker hides their addresses.
- Many addresses together can still flood Relay. That needs protection in front of it.
- If a proxy is added and not listed, all its users share one limit. The API logs a warning when it sees this.
- The console believes nobody. A TLS proxy in front of it would make all visitors look alike, so Phase 7 must change this together with the proxy.
- The console relies on a Node diagnostics channel that Node marks as experimental. A test through the built console fails if it stops working.

## Revisit when
Relay runs behind a public proxy or on more than a few replicas, or measurements show that honest users reach a limit.
