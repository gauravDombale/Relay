import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fetchStaging, folder, liveColour } from '../../scripts/staging-client.mjs';
import { Visitor } from '../support/visitor.ts';

// Loses the database of the running staging stack, and brings it back from its backups.
// Start staging first with `npm run staging:up`. At the end it runs on the restored database. The
// old one is kept, and the last test names it.

const execute = promisify(execFile);
/** Never throws, because many tests are about something that must fail. */
const attempt = async (program: string, args: string[]) => {
  try {
    const { stdout, stderr } = await execute(program, args, { maxBuffer: 1e8 });
    return { code: 0, text: stdout + stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, text: failed.stdout + failed.stderr };
  }
};
const docker = async (...args: string[]) => {
  const { code, text } = await attempt('docker', args);
  assert.equal(code, 0, `docker ${args.join(' ')}\n${text}`);
  return text.trim();
};
const staging = (...args: string[]) => attempt('node', ['scripts/staging.mjs', ...args]);
const works = async (...args: string[]) => {
  const { code, text } = await staging(...args);
  assert.equal(code, 0, text);
  return text;
};

const image = 'relay/postgres:18.7-pgbackrest2.60.2';
const postgres = 'relay-staging-postgres-1';
const sqlIn = (container: string, statement: string) =>
  docker('exec', container, 'psql', '-U', 'postgres', '-d', 'relay', '-Atc', statement);
const sql = (statement: string) => sqlIn(postgres, statement);
const volumeInUse = () =>
  docker(
    ...['inspect', postgres, '--format'],
    '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}',
  );
async function until<T>(what: string, seconds: number, ask: () => Promise<T | undefined>) {
  const deadline = Date.now() + seconds * 1_000;
  for (;;) {
    const found = await ask();
    if (found !== undefined) return found;
    assert.ok(Date.now() < deadline, `${what}: not after ${seconds} s`);
    await delay(200);
  }
}
/** The numbers that the alerts are about, as Prometheus would read them. */
async function metric(name: string): Promise<number> {
  const scheduler = `relay-staging-${await liveColour()}-scheduler-1`;
  const script = `fetch('http://127.0.0.1:3000/metrics').then((a) => a.text()).then((t) => console.log(t))`;
  const text = await docker('exec', scheduler, '/usr/local/bin/node', '-e', script);
  const line = text.split('\n').find((one) => one.startsWith(`${name} `)) ?? assert.fail(name);
  return Number(line.slice(name.length + 1).replace('+Inf', 'Infinity'));
}
/** Makes everything up to now part of the backups, without waiting for the minute to pass. */
async function archived(): Promise<void> {
  // Something must be in the file, or there is nothing to switch and to archive.
  await sql("SELECT pg_logical_emit_message(true, 'test', 'archive this')");
  const file = await sql('SELECT pg_walfile_name(pg_switch_wal())');
  await until('the archive', 30, async () =>
    (await sql(`SELECT last_archived_wal >= '${file}' FROM pg_stat_archiver`)) === 't'
      ? true
      : undefined,
  );
}

const planted = `planted-${randomUUID().slice(0, 8)}`;
const temporary: string[] = [];
let secrets: string;
let person: Visitor;
let base: string;
let quick: string;

/** A volume or container that disappears after the tests. */
function temporaryName(): string {
  const name = `relay-restore-test-${randomUUID().slice(0, 8)}`;
  temporary.push(name);
  return name;
}
async function workflow(name: string, nodes: object[]): Promise<string> {
  const definition = {
    schemaVersion: 1,
    nodes: nodes.map((node) => ({ handlerVersion: 1, ...node })),
  };
  const made = await person.json('POST', `${base}/workflows`, { name, definition });
  const path = `${base}/workflows/${String(made['id'])}`;
  await person.json('POST', `${path}/publish`, undefined, { 'if-match': '"1"' });
  return path;
}
const startRun = async (path: string): Promise<string> => {
  const key = { 'idempotency-key': randomUUID() };
  return String((await person.json('POST', `${path}/runs`, { input: {} }, key))['id']);
};
const succeeded = (run: string) =>
  until('the run', 60, async () =>
    (await person.json('GET', `${base}/runs/${run}`))['status'] === 'SUCCEEDED' ? true : undefined,
  );

before(async () => {
  const live = await attempt('docker', ['inspect', postgres, '--format', '{{.State.Status}}']);
  assert.equal(live.text.trim(), 'running', 'Staging does not run: npm run staging:up');
  secrets = await mkdtemp(join(tmpdir(), 'relay-restore-test-'));
  person = new Visitor();
  await person.signIn();
  const { tenants } = await person.json('GET', '/me');
  const name = 'Restore test';
  const known = (tenants as { id: string; name: string }[]).find((one) => one.name === name);
  const { id } = known ?? (await person.json('POST', '/tenants', { name }));
  base = `/tenants/${String(id)}`;
  quick = await workflow(planted, [{ id: 'a', type: 'demo.fetch', config: { durationMs: 50 } }]);
});
after(async () => {
  await attempt('docker', ['rm', '--force', ...temporary]);
  await attempt('docker', ['volume', 'rm', ...temporary]);
  await rm(secrets, { recursive: true, force: true });
});

const key = `${folder}/.secrets/backup_key`;
/** The backup program on a storage of our choice, like the real one without its own network. */
const program = (storage: string, options: string[], ...command: string[]) =>
  attempt('docker', [
    ...['run', '--rm', '--network', 'none', '--user', 'postgres', '--entrypoint', 'relay-backup'],
    ...['--volume', `${storage}:/var/lib/pgbackrest`],
    ...['--volume', `${key}:/etc/pgbackrest/conf.d/key.conf:ro`, ...options, image, ...command],
  ]);
const shell = (volumes: string[], script: string) =>
  docker(
    ...['run', '--rm', '--network', 'none', '--entrypoint', 'bash'],
    ...volumes.flatMap((volume) => ['--volume', volume]),
    ...[image, '-euo', 'pipefail', '-c', script],
  );

describe('the backups', () => {
  it('are made, and the numbers for the alerts say so', async () => {
    await archived();
    assert.match(await works('backup'), /checked: every backup/);
    await until('the numbers', 15, async () =>
      (await metric('relay_backup_age_seconds{of="backup"}')) < 30 ? true : undefined,
    );
    assert.ok((await metric('relay_backup_age_seconds{of="check"}')) < 30);
    assert.ok((await metric('relay_backup_age_seconds{of="archive"}')) < 90);
    assert.equal(await metric('relay_backup_damaged'), 0);
  });

  it('cannot be read by others, and the key is nowhere else', async () => {
    const secret = /cipher-pass=(\w{64})/.exec(await readFile(key, 'utf8'))?.[1] ?? assert.fail();
    const search = (volume: string, text: string) =>
      shell([`${volume}:/v:ro`], `{ grep -rlaF '${text}' /v || true; } | wc -l`);
    // The same search finds it in the database, so 0 means something.
    await sql('CHECKPOINT');
    assert.notEqual(await search(await volumeInUse(), planted), '0');
    assert.equal(await search('relay-staging_backups', planted), '0');
    assert.equal(await search('relay-staging_backups', secret), '0');
    assert.equal(await search(await volumeInUse(), secret), '0');
    const ids = (await docker('ps', '--quiet', '--filter', 'name=relay-staging')).split('\n');
    const said = await Promise.all([
      docker('inspect', ...ids),
      docker('history', '--no-trunc', image),
      ...ids.map((id) => docker('logs', id)),
    ]);
    assert.match(said.join('\n'), /backup made|checked: every backup|starting PostgreSQL/);
    assert.ok(!said.join('\n').includes(secret));

    const other = join(secrets, 'other');
    await writeFile(other, `[global]\nrepo1-cipher-pass=${'0'.repeat(64)}\n`, { mode: 0o644 });
    const target = temporaryName();
    const wrong = await attempt('docker', [
      ...['run', '--rm', '--network', 'none', '--user', 'postgres'],
      ...['--entrypoint', 'relay-backup', '--volume', `${target}:/var/lib/postgresql`],
      ...['--volume', 'relay-staging_backups:/var/lib/pgbackrest:ro'],
      ...['--volume', `${other}:/etc/pgbackrest/conf.d/key.conf:ro`, image, 'restore'],
    ]);
    assert.notEqual(wrong.code, 0, wrong.text);
  });

  it('are found to be damaged, whatever is wrong with them', async () => {
    const socket = ['--volume', 'relay-staging_socket:/var/run/postgresql:ro'];
    const check = (storage: string, record: 'yes' | 'no') =>
      program(storage, [...socket, '--env', `RECORD=${record}`], 'check');
    const copy = async (damage: string) => {
      const name = temporaryName();
      await shell(
        ['relay-staging_backups:/from:ro', `${name}:/to`],
        `cp -a /from/. /to && chown postgres /to && chmod 700 /to && cd /to
         log() { find archive -type f -name '*.zst' | sort; }
         part() { find backup/relay/*F/pg_data -type f -size +"$1" | sed -n 1p; }
         ${damage}`,
      );
      return name;
    };
    // At least four files of the log, so that one between others can be taken away.
    for (let index = 0; index < 4; index += 1) await archived();
    const change = 'printf XXXX | dd of="$file" bs=1 seek=100 conv=notrunc status=none';
    const good = await check(await copy(':'), 'no');
    assert.equal(good.code, 0, good.text);
    const cases: [what: string, damage: string, said: RegExp][] = [
      ['a changed file', `file="$(part 50k)"; ${change}`, /backup \S+: invalid/],
      ['a missing file', 'rm "$(part 50k)"', /backup \S+: invalid/],
      ['a missing backup', 'rm -r "$(ls -d backup/relay/*F | tail -1)"', /manifest missing/],
      // pgBackRest keeps two copies of a backup's list of files, and one is enough for a restore.
      [
        'a changed list of files',
        `for file in "$(ls -d backup/relay/*F | tail -1)"/backup.manifest{,.copy}; do ${change}; done`,
        /backup \S+: invalid/,
      ],
      ['a changed log', `file="$(log | tail -1)"; ${change}`, /the log: .*[1-9]/],
      ['a missing log', 'rm "$(log | tail -2 | sed -n 1p)"', /1 file\(s\) of the log are missing/],
    ];
    const answers = await Promise.all(
      cases.map(async ([what, damage, said]) => {
        const { code, text } = await check(await copy(damage), 'no');
        return { what, code, text, said };
      }),
    );
    for (const { what, code, text, said } of answers) {
      assert.equal(code, 1, `${what}: ${text}`);
      assert.match(text, said, what);
    }
    const empty = await check(await copy('rm -r archive backup'), 'no');
    assert.notEqual(empty.code, 0, empty.text);

    // Such a result reaches the alert, and the next good one ends it.
    const broken = await copy('rm "$(part 50k)"');
    assert.equal((await check(broken, 'yes')).code, 1);
    await until('the number for the alert', 15, async () =>
      (await metric('relay_backup_damaged')) === 1 ? true : undefined,
    );
    await works('check-backups');
    await until('the end of it', 15, async () =>
      (await metric('relay_backup_damaged')) === 0 ? true : undefined,
    );
  });

  it('can also bring back the state of an earlier moment', async () => {
    const named = async (name: string) => {
      await workflow(name, [{ id: 'a', type: 'demo.fetch' }]);
      await delay(1_100);
    };
    await named(`${planted}-before`);
    const moment = await sql("SELECT to_char(clock_timestamp(), 'YYYY-MM-DD HH24:MI:SS.USOF')");
    await delay(100);
    await named(`${planted}-mistake`);
    await archived();
    const [data, container] = [temporaryName(), temporaryName()];
    const into = ['--volume', `${data}:/var/lib/postgresql`];
    const target = [`--target=${moment}`, '--type=time', '--target-action=promote'];
    const restored = await program('relay-staging_backups', into, 'restore', ...target);
    assert.equal(restored.code, 0, restored.text);
    // It may read the backups, but must not add to them.
    await docker(
      ...['run', '--detach', '--name', container, '--network', 'none', ...into],
      ...['--volume', 'relay-staging_backups:/var/lib/pgbackrest:ro'],
      ...['--volume', `${key}:/etc/pgbackrest/conf.d/key.conf:ro`],
      ...[image, 'postgres', '-c', 'archive_mode=off'],
    );
    const names = `SELECT string_agg(name, ' ' ORDER BY name) FROM relay.workflows
      WHERE name LIKE '${planted}-%' AND NOT pg_is_in_recovery()`;
    const found = await until('the earlier state', 60, async () => {
      const ask = ['exec', container, 'psql', '-U', 'postgres', '-d', 'relay', '-Atc', names];
      const { code, text } = await attempt('docker', ask);
      return code === 0 && text.trim() !== '' ? text.trim() : undefined;
    });
    assert.equal(found, `${planted}-before`);
  });

  it('never replace a database that is there', async () => {
    const before = await sql('SELECT system_identifier FROM pg_control_system()');
    const running = await staging('restore');
    assert.equal(running.code, 1);
    assert.match(running.text, /Staging still runs/);
    const into = ['--volume', `${await volumeInUse()}:/var/lib/postgresql`];
    const refused = await program('relay-staging_backups', into, 'restore');
    assert.equal(refused.code, 3, refused.text);
    assert.match(refused.text, /already a database/);
    assert.equal(await sql('SELECT system_identifier FROM pg_control_system()'), before);
    for (const option of [['--delta'], ['--until', 'now; rm'], ['--set', '../x']]) {
      assert.equal((await staging('restore', ...option)).code, 1, option.join(' '));
    }
  });
});

it('a lost database comes back within the targets, and Relay goes on (F26)', async (t) => {
  // Waits for a long task first, so the charge has not started when the last backup is made.
  const unsafe = await workflow(`${planted}-charge`, [
    { id: 'slow', type: 'demo.fetch', config: { durationMs: 20_000 } },
    { id: 'charge', type: 'demo.charge', dependsOn: ['slow'] },
  ]);
  await archived();
  const charging = await startRun(unsafe);
  await archived();

  // Work goes on until shortly before the next minute is archived. That is the worst moment.
  const accepted: { run: string; at: number }[] = [];
  const age = () =>
    sql(`SELECT extract(epoch FROM clock_timestamp() - last_archived_time) FROM pg_stat_archiver`);
  await until('the worst moment', 130, async () => {
    accepted.push({ run: await startRun(quick), at: Date.now() });
    return Number(await age()) > 50 ? true : undefined;
  });
  const old = await volumeInUse();
  const lostAt = Date.now();
  await docker('kill', postgres);

  const steps: Record<string, number> = {};
  const step = async (name: string, action: () => Promise<unknown>) => {
    const began = performance.now();
    const result = await action();
    steps[name] = Math.round((performance.now() - began) / 1_000);
    return String(result);
  };
  await step('stop', () => works('down'));
  const said = await step('restore', () => works('restore'));
  await step('start', async () => works('up', `${folder}/.state/${await liveColour()}.json`));
  // The old session is gone, also for somebody who had signed out in the lost minute.
  assert.equal((await person.send('GET', '/api/v1/me')).status, 401);
  await step('sign in and run', async () => {
    person = new Visitor();
    await person.signIn();
    await succeeded(await startRun(quick));
  });
  const rto = (Date.now() - lostAt) / 1_000;

  const ids = accepted.map(({ run }) => `'${run}'`).join();
  const kept = new Set(
    (await sql(`SELECT id FROM relay.workflow_runs WHERE id IN (${ids})`)).split('\n'),
  );
  const firstLost = accepted.findIndex(({ run }) => !kept.has(run));
  const rpo = firstLost < 0 ? 0 : (lostAt - (accepted[firstLost]?.at ?? NaN)) / 1_000;
  t.diagnostic(
    JSON.stringify({
      rpoSeconds: Math.round(rpo),
      rtoSeconds: Math.round(rto),
      steps,
      accepted: accepted.length,
      lost: accepted.length - kept.size,
      database: await sql(`SELECT pg_size_pretty(pg_database_size('relay'))`),
      replaced: old,
    }),
  );
  assert.ok(firstLost >= 0, 'something was lost, so the moment was a bad one');
  assert.ok(
    accepted.slice(firstLost).every(({ run }) => !kept.has(run)),
    'only the end is missing, and nothing in between',
  );
  assert.ok(rpo <= 300, `${rpo} s of work are lost`);
  assert.ok(rto <= 3_600, `${rto} s`);

  // What was kept is complete, and goes on.
  for (const { run } of accepted.slice(Math.max(0, firstLost - 5), firstLost)) await succeeded(run);
  const problems = `SELECT count(*) FROM relay.tenants t, relay.find_inconsistencies(t.id)`;
  assert.equal(await sql(problems), '0');
  // The charge may have happened in the lost minute, so a person decides.
  assert.match(said, new RegExp(charging));
  const held = await person.json('GET', `${base}/runs/${charging}`);
  assert.equal(held['status'], 'PAUSED');
  await person.json('POST', `${base}/runs/${charging}/cancel`, {});

  // The new database is protected as the old one was, and the old one is still there.
  assert.notEqual(await volumeInUse(), old);
  assert.equal(await docker('volume', 'inspect', old, '--format', '{{.Name}}'), old);
  await archived();
  assert.match(await works('check-backups'), /checked: every backup/);
  assert.equal((await fetchStaging('/sign-in')).status, 200);
});
