# ADR 0014: A new release starts beside the old one

Status: Accepted · 2026-12-31 · Refines [ADR 0007](0007-deployment-and-retention.md) and [ADR 0013](0013-https-proxy.md)

## Context
An upgrade must lose no accepted run and refuse no request. A program that stops refuses new connections at once, so something must already have sent new requests elsewhere. Browsers also load a page and its scripts in several requests, which must not come from two versions.

## Alternatives
- **Replace the replicas one by one:** needs no second set of programs. But both versions answer the same browser for a while, and the proxy only learns from failed health checks that a replica is leaving. Each program would need a phase in which it says that it is not ready but still answers.
- **Reload the proxy with another configuration:** exact, but it closes the connections of visitors, and a request sent at that moment can fail.
- **An orchestrator such as Kubernetes:** has all of this. It is excluded without a measured need.

## Decision
- Two complete sets of programs can exist, **blue** and **green**. Each is a Compose project of its own with one release. The console of a set only reaches the API of the same set.
- An upgrade runs in this order:
  1. The migration of the new release, while the old one works. If it does not get its lock in time, it changes nothing and is tried again.
  2. The new programs, one after another. They must be ready, and the new console must reach the new API.
  3. The switch. The proxy looks for one file at each request, so nothing restarts and open requests go on.
  4. After 16 seconds the old programs stop. A request may take 15 seconds to arrive. Workers finish their tasks, and event streams end and continue at the new release.
- If anything fails before the switch, the new programs stop and the old ones were never touched.
- **A rollback is the same procedure with the release before.** The schema stays. So every migration must keep the previous version working: add first, and remove only in a later release, when no version needs it.
- CI checks this rule: the version before the newest migration must pass its own tests on today's schema, and a published migration may not change.

## Consequences
- During an upgrade, all programs of Relay exist twice. The [connection budget](../architecture.md#connection-budget) already counts this.
- Two versions work on one database for about a minute, and after a rollback for as long as it lasts.
- A page that was open before the switch comes from the old version.
- The proxy, the database and the sign-in provider exist once. Replacing one of them interrupts. A real deployment needs two proxies behind one address.
- This runs on one computer and is not high availability.

## Revisit when
A real deployment target is chosen, or programs run on more than one computer.
