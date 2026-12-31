# ADR 0013: Caddy ends HTTPS in front of Relay

Status: Accepted · 2026-12-30 · Refines [ADR 0010](0010-console-as-same-origin-proxy.md)

## Context
With production settings, Relay refuses plain HTTP: the console's address and the sign-in provider must use HTTPS. Nothing in Relay ends HTTPS, so these settings have never run as a whole. An API that stops also refuses new connections at once ([slice 6.5](../progress.md)), so something must send requests to another replica during an upgrade.

## Alternatives
- **nginx:** the most widespread, and small. Its free version has no active health checks, so it learns that a replica is gone only from failed requests. Certificates need a second program.
- **Traefik:** follows containers by itself, but for that it wants access to Docker, which is as good as root on the host.
- **HTTPS in the console's Node server:** no new part, but certificates, renewal and balancing would be our own code.
- **A cloud load balancer:** a good choice for a real deployment. It costs money and cannot be tried on this computer.

## Decision
- Caddy 2.11.x is the only program with a published port in staging. It ends HTTPS and forwards everything to the console, which stays the proxy for the API as in ADR 0010.
- It asks each replica whether it is ready, and tries another one if a connection cannot be made. A request that may change something is never repeated by the proxy, because only the client knows the key that makes this safe. A GET can be repeated once, if a connection that was kept open breaks.
- Locally, it issues its own certificates. The same file works with public ones, which would need a domain and a separate decision about exposure.
- It replaces what a visitor claims about their address, and the console trusts only this proxy. The limits per address ([ADR 0011](0011-request-limits-per-address.md)) then see real addresses.
- Its administration interface is off, and it runs without root, a shell or any special right.
- **Built here from its source**, with every library fixed by a checksum. The official 2.11.9 contains a Go version and libraries with six known high-severity problems, some of them in handling HTTP. The same version built with Go 1.27.5 has none with a fix left. This was found while building slice 7.2, after the approval; the owner approved it on 2026-12-31.

## Consequences
- One more image to scan and update. Because it is built here, a new Go version is also our task, until an official release catches up. It is in the path of every browser request.
- One proxy on one computer is a single point of failure. This is not high availability.
- A browser warns about the local certificates unless their authority is trusted on that computer. Tests trust it only for themselves.

## Revisit when
A real deployment target is chosen, because it may bring its own load balancer.
