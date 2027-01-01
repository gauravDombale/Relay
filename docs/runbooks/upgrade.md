# Upgrade, rollback and secrets

For staging, the only place where a release runs. Why it works this way is in [ADR 0014](../adr/0014-upgrades-beside-the-old-release.md).

## Before an upgrade

1. CI is green for the commit, above all the jobs `release` and `previous`. The second proves that the running version works on the new schema.
2. The backups are good, and a new one is made: `npm run staging:backup`. It ends with an error if anything is damaged.
3. The computer has about 300 MB of free memory, because both releases run for a minute.
4. Read the new migrations, if there are any. One that takes something away must come a release later than the code that stopped using it.

## Upgrade

```sh
npm run staging:up
npm run test:staging
```

The first command builds the last commit, or takes its images if they exist. It applies the migrations, starts the new programs beside the old ones, switches and stops the old ones. Visitors notice nothing. Expect one to two minutes, and longer if the images must be built.

**If it fails,** it says `The old one still runs`, and nothing was switched. A migration may have been applied already; the old version works with it. Repair the cause and repeat the command.

## Rollback

```sh
npm run staging:rollback
```

Use it when the new version behaves wrongly. It takes back the programs and **not** the schema. No data is lost, and runs that started meanwhile go on.

- It knows only the one release before. For an older one: `node scripts/staging.mjs up artifacts/releases/<version>.json`. That version must know the schema. Nobody has tested more than one migration back.
- A rollback does not repair wrong data. If a release destroyed something, see [restore.md](restore.md), which loses everything since.

## What an upgrade does not replace

The proxy, the database, the backup program and the sign-in provider exist once. After a change to one of them, or to a network:

```sh
npm run staging:backup
npm run staging:down
npm run staging:up
```

This interrupts for one to two minutes. Accepted runs wait and then go on.

- **A new minor version of PostgreSQL** is a new digest in `infra/docker/postgres/Dockerfile`, and in the other files that name it. It uses the same data.
- **A new major version** does not read the old data. It needs a plan of its own, and is not prepared.
- **The certificate of the database** ends two years after staging was set up, and nothing warns about it. To see the date: `openssl x509 -enddate -noout -in infra/staging/.state/database.crt`.

## Replace a password of the database

For one of `api`, `scheduler`, `worker` or `migrator`, for example because somebody may have seen it. The programs read it only when they start, so there is a short interruption.

```sh
role=worker
file="infra/staging/.secrets/relay_${role}_password"
openssl rand -hex 24 | tr -d '\n' > "$file.new"
{ echo "SET log_min_error_statement = 'panic';"; echo "ALTER ROLE relay_$role PASSWORD '$(cat "$file.new")';"; } |
  docker exec -i relay-staging-postgres-1 psql -U postgres -v ON_ERROR_STOP=1 &&
  cat "$file.new" > "$file" && rm "$file.new"
docker restart $(docker ps --quiet --filter "name=relay-staging-.*-$role")
npm run test:staging
```

For `migrator` there is nothing to restart. After a restore to a moment before the change, the database has the old password again, so repeat this.

**The key of the backups** cannot be replaced this way: the old backups need the old key. If somebody has seen it, the backups themselves must be out of their reach.
