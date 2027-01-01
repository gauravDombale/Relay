# High availability: design and costs

Status: **design only, 2027-01-01.** Nothing here was bought, deployed or tested as a whole. Everything that exists runs on one computer and is **not** highly available. Buying or deploying any of this needs the owner's decision first.

## What it must do

| Target | Value | Source |
|---|---|---|
| Availability of the API | 99.9% in 30 days, so at most 43 min away | [Objectives](product.md#service-level-objectives) |
| Accepted runs lost when one machine or one data centre fails | 0 | The same |
| Lost work and time until Relay works again, if the database is lost completely | At most 5 min and 60 min | The same |

## Design

Two data centres ("zones") of one region. Every program runs in both, and one database has a copy in the second zone that confirms each commit.

```mermaid
flowchart TD
  U[Visitors] --> LB[Load balancer in both zones, ends HTTPS]
  LB --> WA[web A] & WB[web B]
  WA & WB --> I[Internal address of the API]
  I --> AA[api A] & AB[api B]
  AA & AB & SA[scheduler A] & SB[scheduler B] & RA[2 workers A] & RB[2 workers B] --> DB[(PostgreSQL, zone A)]
  DB -->|confirms every commit| ST[(Standby, zone B)]
  DB -->|backups and log| O[(Storage in another region)]
  AA & AB --> IDP[Sign-in provider]
```

| What fails | What happens | Basis |
|---|---|---|
| One program | Its copy goes on. Attempts of a lost worker start again after at most 30 s, except those that must not run twice | Tested on one computer: F4, F5, F11, F15, F16 |
| One zone without the database | Half of the programs are left. 2 workers are enough for the steady load, and have little room at the peak | Calculated in the [capacity model](performance/capacity-model.md) |
| The zone of the database | The standby takes over, "typically within one to two minutes" says the [provider](https://aws.amazon.com/rds/features/multi-az/). Until then the API answers 503 and nothing new starts. Committed work is kept | A crash and restart of PostgreSQL is tested (F9). **A change to a standby is not** |
| The whole region, or somebody deletes the database | A restore from the backups in the other region, by hand | A restore on one computer is tested (F26). Another region is not |

**Why the copy must confirm each commit:** otherwise a change of zone loses the last moments, and with them runs that were already accepted with `202`. The price is time. Each commit waits for the other zone, and changes of one workspace wait for each other. With 3 ms per commit, one workspace reaches only about 330 changes/s and misses the peak target of 383 ([capacity model](performance/capacity-model.md#tenant-lock)). This is the first thing to measure there. If it is too slow, several completions must share one commit.

**Why no second database that also accepts changes:** Relay's correctness rests on one authority with locks. Two would need rules for conflicts, which cannot be had without giving up a guarantee.

## Does it reach 99.9%?

On paper, yes, with little room. The provider promises 99.95% for a [database with a standby](https://aws.amazon.com/rds/sla/), 99.99% for the [load balancer](https://aws.amazon.com/elasticloadbalancing/sla/) and 99.99% for the [programs](https://aws.amazon.com/compute/sla/) in two zones. Multiplied, that is **99.93%, or about 30 of the 43 minutes**. The rest must cover our own mistakes, the sign-in provider and every upgrade that goes wrong.

Such a promise is paid back in credits when it is broken. It does not prevent anything. A statement about Relay's own availability needs a month of measurements.

## Costs

AWS as an example, because its price list is public and it offers PostgreSQL 18.7, the version that Relay uses. Region US East, list prices of December 2026 in US dollars for 730 hours, without tax, discounts or support. The sizes are for the [steady load](performance/capacity-model.md#declared-workloads) of 1 run per second with 30 days of history.

| Part | Amount | Per month |
|---|---|---|
| Database with a standby | `db.m8g.large`, 2 processors, 8 GB, $0.336/h | 245 |
| Its storage in both zones | 100 GB at $0.23 | 23 |
| Programs | 2 API, 2 web, 2 schedulers, 4 workers, each ¼ processor and 512 MB | 72 |
| Way out to the sign-in provider | 2 gateways at $0.045/h, 20 GB | 67 |
| Load balancer | 1, small load | 22 |
| Public addresses | 4 at $0.005/h | 15 |
| Backups in another region | 83 GB at $0.095, without the transfer | 8 |
| Secrets, logs (10 GB, assumed), alarms, image storage | | 10 |
| **Total** | | **about 460** |

| Variant | Per month | What is different |
|---|---|---|
| With `db.t4g.medium` instead | about 310 | 4 GB of memory and a processor that slows down after a longer load. Enough to try it, not for the peak |
| The same without any second copy: 1 of each program, one zone | about 170 | One failure stops Relay. The accepted work is only as safe as the last minute of backups |
| This computer, as now | 0 | One failure stops Relay, and the backups are lost with the computer |

The second variant has 4 programs, `db.t4g.medium` in one zone ($0.065/h), 1 gateway and 3 addresses, and otherwise the same parts. Not included: a test environment of the same kind, a sign-in provider, monitoring with its own storage, outgoing traffic, and the work of the people who run it. That work is likely the largest part.

Sources: the provider's public price files, such as [the one for databases](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-1/index.csv) (large), for RDS, ECS, ELB, VPC, Secrets Manager, CloudWatch and ECR, read on 2027-01-01, and its [page for gateways](https://aws.amazon.com/vpc/pricing/). [Version 18.7](https://docs.aws.amazon.com/AmazonRDS/latest/PostgreSQLReleaseNotes/postgresql-release-calendar.html) has been offered since 2026-11-26.

## Alternatives

| Alternative | Why not |
|---|---|
| Our own PostgreSQL with a standby and a program that switches | Cheaper machines. But switching wrongly can leave two databases that both accept changes, and the person on call for that would be us |
| Kubernetes | Excluded without a measured need. Ten programs do not need it |
| Two computers with Compose and one address that moves | Does not solve the database, which is the difficult part |
| A standby that does not confirm | Faster commits, but it can lose accepted runs |

## What is missing before it could be built

Found by comparing the design with the code. The first was tried with a real PostgreSQL and is solved; the others are open.

| # | Gap | What is needed |
|---|---|---|
| 1 | **Solved:** the script that creates the roles needed a superuser, whom no managed database offers | It now also works for an administrator who may create roles. The test for it also applies every migration |
| 2 | The backups of [ADR 0015](adr/0015-backups-with-pgbackrest.md) need access to the database's files, which a managed database does not give | Use the provider's backups with a copy in another region. A small job must write their age into `backup_state`; until then `RelayBackupOld` fires, rightly |
| 3 | `npm run staging:restore` pauses what may have run twice. With the provider's restore, nobody does | A step in the runbook: call `relay.after_restore()` before any program starts. It works without a superuser, which a test proves |
| 4 | Images exist only on the computer that built them | A registry, and signatures, because then others handle them too |
| 5 | The release script works with Compose on one computer | The same order with the provider's tools: migration, new programs beside the old, check, switch. ADR 0014 stays valid |
| 6 | The console closes unused connections after 5 s. A load balancer usually keeps them longer, and would send requests into closed ones | Set `KEEP_ALIVE_TIMEOUT`, which Next.js reads, above the time of the load balancer, and test it. In staging, Caddy gives up first. The API already waits 65 s |
| 7 | Limits per address and for event streams count in each process | With 2 replicas they are twice as high. Acceptable, but a flood from many addresses needs protection in front |
| 8 | Nobody receives alerts, and nothing collects metrics outside the development stack | Decide who is called, and how. Without that, 99.9% is not possible: 43 minutes pass quickly if nobody knows |
| 9 | After a change to the standby, its clock counts. Leases are compared with the clock of the database | Clocks that differ by 1 s end a lease 1 s early or late. Fences keep this correct. Measure it in the test below |
| 10 | Never tested: a standby that takes over under load | Kill the primary while runs start, and check that every accepted run finishes. Possible on one computer, and a candidate for Phase 8 |

## Decision for now

Stay with one computer. This design is the plan if Relay ever gets users. The order would be: gaps 8 and 10, which cost nothing to begin with, then 4 to 6, and only then the first paid resource.
