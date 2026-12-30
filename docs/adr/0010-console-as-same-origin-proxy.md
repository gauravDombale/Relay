# ADR 0010: The console's server is the same-origin proxy

Status: Accepted · 2026-12-27 · Refines [ADR 0006](0006-api-and-sse.md)

## Context
ADR 0006 puts the console and the API on one origin behind a reverse proxy, so that the session cookie and the CSRF check work without CORS. Slice 5.1 needed that origin, but the local stack had no proxy.

## Alternatives
- **A separate proxy container:** the usual design, but one more image to pin, scan and configure, and it does nothing else for a local stack yet.
- **CORS between two origins:** no proxy, but it weakens the cookie rules and adds a policy that must be kept correct.
- **Next.js reads the data on the server:** would put session handling, and in time access decisions, in a second place.

## Decision
The console's server forwards `/api` and `/auth` to the API unchanged, and serves everything else itself. It makes no access decision and holds no secret. The API stays the only authorization point, as ADR 0006 requires. The API's address is read when the server starts, so one image works everywhere.

## Consequences
- The console is in the path of browser requests. If it dies, browsers cannot reach the API through it. API clients that call the API directly are not affected.
- It buffers a request before the API refuses it at 1.2 MB: up to 10 MB at first, and up to 1.3 MB since slice 6.1.
- Event streams pass through it. Slice 5.3 proved with a real browser that events arrive while a stream is open, and that leaving the page ends the stream at the API. This needs `no-transform`, or the console's server compresses the stream and holds it back.

## Revisit when
TLS is needed outside this computer (Phase 7), or event streams or load make the extra step a problem. A dedicated proxy can then take over without changes to either program.
