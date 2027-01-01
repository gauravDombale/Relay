# The database is lost or damaged

How to bring staging back from its backups, and what a restore cannot bring back. `npm run test:restore` follows these steps with a real loss; the results are at the end.

**Two things are needed:** the volume `relay-staging_backups` and the file `infra/staging/.secrets/backup_key`. Without the key, no backup can be read, by anybody. Keep a copy of it in a password manager, and not beside the backups.

## Before you begin

- A restore goes back in time. Is the database really lost? If only a program fails, see [alerts.md](alerts.md).
- Nothing is overwritten. The restored database gets a volume of its own, and the old one stays for later.

## Restore the newest state

```sh
npm run staging:down       # every program must stop, also those that seem broken
npm run staging:restore    # says up to which moment the work is there, and what is paused
npm run staging:up
npm run staging:check-backups
```

`staging:up` uses the last commit. To start the release from before instead, name its file: `node scripts/staging.mjs up artifacts/releases/<version>.json`.

## Restore an earlier moment

For example, because somebody deleted something by mistake. **Everything after that moment is lost for all workspaces.** It can be at most 7 days ago.

```sh
npm run staging:restore -- --until "2027-01-01T09:30:00Z"
```

If the newest backup itself is damaged, begin with an older one. The changes since then are still applied. `docker exec relay-staging-backup-1 pgbackrest info` shows the names while staging runs.

```sh
npm run staging:restore -- --set 20270101-082201F
```

## Afterwards

1. **Look at the paused runs.** The command lists them. Each has a task that must not run twice, and that may have run in the lost minutes. Ask the other system, for example the payment provider. Then resume the run if the task did not happen, or cancel it.
2. **Tell everybody how much is lost:** runs started after the named moment do not exist any more, also if the API had accepted them. Whoever starts one again with the same `idempotency-key` gets a new run, and its tasks run a second time.
3. **Take access away again.** Members, API tokens and roles are as they were at that moment. Repeat what was withdrawn since. All sessions have ended, so that a person who signed out stays signed out.
4. Make a backup: `npm run staging:backup`.
5. Remove the old database only when nobody needs it any more. `docker volume ls --filter name=relay-staging_data` lists all. The one in use is named in `infra/staging/.state/data-volume`.

## If it does not work

| Message | Meaning |
|---|---|
| `Staging still runs` | `npm run staging:down` first. An old worker could otherwise finish a task that the restored database gives to another one |
| `backup_key is missing` | Get the copy from where you keep it. There is no other way |
| `unable to load info file`, with `FormatError` | The key belongs to other backups |
| `The restored database does not start` | The log above it says why. With `--until`, the moment is probably later than the last archived change. The old database is still the one in use |
| `backup and archive info files exist but do not match the database` | A new, empty database was started, and refuses to write into the backups of the old one. `npm run staging:down`, then restore |
