# Progress

**Current phase:** 1, foundation. **State:** in progress. Phase 0 was approved by the owner on 2026-12-27.

## Phase 0 checklist

| Deliverable | Document |
|---|---|
| Full specification | [specification.md](specification.md) |
| Requirements and objectives | [product.md](product.md) |
| High-level design | [architecture.md](architecture.md) |
| Low-level design | [low-level-design.md](low-level-design.md) |
| Decisions | [adr/](adr/) 0001-0007 |
| Dependencies | [dependencies.md](dependencies.md) |
| Threat model | [security/threat-model.md](security/threat-model.md) |
| Capacity | [performance/capacity-model.md](performance/capacity-model.md) |
| Demo and failures | [failure-matrix.md](failure-matrix.md) |
| Backlog | [backlog.md](backlog.md) |

## Checks performed, 2026-12-27

| Check | Result |
|---|---|
| Proposed npm set resolves with strict peers | Failed at first (`openapi-typescript` against TypeScript 6); passes with an override |
| `npm audit` on the resolved set | 0 known vulnerabilities |
| API client generation on TypeScript 6.0.3 | Passed on a small sample |
| [Tenant lock measurement](performance/tenant-lock-spike/README.md), two runs | 187 and 192 tx/s with round trips; 5,909 and 5,744 with one call |

## Owner decisions, 2026-12-27

Agreed and applied to the [specification](specification.md):

- State transitions run as single database function calls. The lock order is unchanged.
- R1 scope, with the read-only timeline built before the rest of Phase 4.
- Additions: run timeout, schedule overlap policy, rerun from failed, and a Phase 3 load check.
- 30-day retention sized for steady load; peak is a 10-minute burst.
- Docker Compose v5, and Keycloak as the local identity provider.
- The name stays **Relay**.
- AGENTS.md shortened; its detail moved to the specification.

**Phase 0 gate: approved.** ADRs 0001-0007 are accepted and Phase 1 may start.

## Known blockers
- GitHub CLI is not signed in and there is no remote, so CI workflows cannot run on GitHub yet.
- Benchmark hardware is not chosen. This is needed before Phase 8.

## Next action
Phase 1, slice 1.1.
