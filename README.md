# Relay

A multi-tenant workflow engine built on TypeScript and PostgreSQL. It runs versioned task graphs on distributed workers and recovers when they fail.

**Status: design phase. There is no runnable code yet.**

- [Progress and open decisions](docs/progress.md)
- [Full specification](docs/specification.md)
- [Product requirements](docs/product.md)
- [Architecture](docs/architecture.md) and [low-level design](docs/low-level-design.md)
- [Decision records](docs/adr/)
- [Backlog](docs/backlog.md)

Tasks execute at least once. Relay does not claim exactly-once external effects.
