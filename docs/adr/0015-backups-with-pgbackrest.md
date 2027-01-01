# ADR 0015: Encrypted backups with pgBackRest

Status: Accepted by the owner on 2027-01-01 · Proposed 2026-12-31 · Refines [ADR 0007](0007-deployment-and-retention.md)

## Context
PostgreSQL is the only authority, so losing it loses everything. The targets are at most 5 minutes of lost data and 60 minutes until Relay works again ([product](../product.md)). That needs a base backup plus continuous archiving of the write-ahead log (WAL), both encrypted, and a restore that was really done.

## Alternatives

| | pgBackRest 2.60.2 | WAL-G 3.0.10 | Barman 3.21 | PostgreSQL's tools and our scripts |
|---|---|---|---|---|
| Adds to the database image | One library and the program, 1.8 MB, from PostgreSQL's own Debian packages | A program built for Ubuntu, or built by us from source | Python and 18 packages, 40 MB | A program for encryption, 6.6 MB |
| Encryption | AES-256, one secret key | One secret key, or OpenPGP with a public key | OpenPGP with a public key; not for a streamed WAL | Our choice, with a public key |
| Finds a damaged backup | Checksum of every file, `verify` command | Checks the WAL and data pages | Yes | We would write it |
| Removes old backups safely | Yes | Yes | Yes | We would write it |
| License | MIT | Apache 2.0 | GPL 3.0 | PostgreSQL |

- **Our own scripts** need no new program for the backup itself, but the difficult parts, such as removing old files only when no backup needs them, would be our code. A mistake there shows only during a restore.
- **Barman** is made for a separate backup server for many databases. That is more than Relay needs.
- **WAL-G** is made for cloud storage. Its public-key encryption is an advantage. It has no package for our Debian image, so building it would be our task, as with Caddy.

## Decision
pgBackRest, in one exact version from PostgreSQL's package archive, in a database image that Relay builds from the pinned official one.

- The WAL is archived at least every 60 seconds.
- Backups go to a storage of their own that only the database can write.
- A command makes a backup, one restores into an **empty** system and refuses any other, and one checks the backups. An alert is raised when the last good backup or the archived WAL is too old.
- The key is a secret of its own and is never stored with the backups. **Without it, no backup can be read.**

**Tried on 2026-12-31** in a throwaway container with PostgreSQL 18.7 and 300,000 rows: the backup took 2.6 s and the restore 3.0 s. All changes that were archived after the backup came back, and one that was not archived was missing, as expected. No text of the rows was readable in the backup, and a wrong key was refused. These numbers say nothing about a large database.

## Consequences
- One more image to build, scan and update.
- **Its future is less certain than its quality.** Its only maintainer stopped the project in April 2026 for lack of money. Nine companies have paid for it since, and it had five releases from September to December. We review it monthly. A backup can only be read by pgBackRest, so a change of tool means keeping it until old backups expire.
- Whoever takes over the database's computer also has the key, and can read and delete old backups. Public-key encryption would only protect their content.
- `verify` reports a damaged file but ends with success. It says nothing about a missing file of the log, and "ok" when every backup is gone; that was found while building. Our check reads its report and compares the lists itself, and a test proves each case.
- A restore cannot know what happened in the lost minutes. Runs with a task that must not run twice are paused until a person decides, and all sessions end.
- In staging, the backups lie on the same computer. That protects against a lost or damaged database, but **not** against a lost computer. Storage elsewhere costs money and is a separate decision.

## Revisit when
The project stops again, or a real deployment target brings managed backups.
