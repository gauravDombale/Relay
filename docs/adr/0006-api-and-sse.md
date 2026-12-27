# ADR 0006: REST API with server-sent events

Status: Accepted · 2026-12-27

## Context
Clients need a stable, typed API and near-live run progress. Updates flow only from server to client.

## Alternatives
- **WebSockets:** two-way, but needs its own replay, authentication and proxy handling.
- **GraphQL:** flexible reads, but harder to bound query cost and authorize per field.
- **Polling only:** simplest, and kept as the fallback.
- **Next.js as the backend for the browser:** would create a second place where authorization is enforced.

## Decision
- REST under `/api/v1/tenants/:tenantId`, with JSON Schema for every request and response, and OpenAPI generated from it.
- Errors use RFC 9457 Problem Details with a stable `code` and `requestId`.
- A reverse proxy serves the console and API from one origin. The API is the only authorization point.
- Live progress uses SSE. The event ID is the per-run sequence number, so `Last-Event-ID` resumes exactly.
- Each API replica runs one poller per watched run (every 1 s) and shares the result among its subscribers.
- Bounds: 100 streams per replica, 5 per user, 256 buffered events per client. A slow client is disconnected and resumes from its last event.
- Authorization is rechecked every 60 s and on reconnect.
- If the requested events were removed by retention, the server sends `resync` and the client reloads the run.

## Consequences
- Delivery is delayed by up to about 1 s.
- Any replica can serve a reconnect, because history lives in Postgres.
- Browsers cannot set headers on SSE, so streams use the session cookie. Tokens never appear in URLs.

## Revisit when
Pollers exceed 10% of database load, or users need two-way interaction.
