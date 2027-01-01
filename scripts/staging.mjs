// Runs a release with production settings on this computer:
//   node scripts/staging.mjs up [release file] | rollback | down | reset --yes
//   node scripts/staging.mjs backup | check-backups | restore [--until <time>] [--set <backup>]
// Without a file, it uses the release of the last commit, and builds that if needed. If another
// release runs, the new one takes over without an interruption (ADR 0014).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build, load, verify } from './release.mjs';
import { address, fetchStaging, folder, liveColour, port } from './staging-client.mjs';

const secrets = [
  'postgres_superuser',
  'relay_migrator',
  'relay_api',
  'relay_scheduler',
  'relay_worker',
  'oidc_client',
  'keycloak_admin',
  'keycloak_demo',
];

/** Creates each password once. The folder is private; containers read the files as other users. */
async function createSecrets() {
  const directory = `${folder}/.secrets`;
  await mkdir(directory, { recursive: true });
  await chmod(directory, 0o700);
  for (const name of secrets) {
    const file = `${directory}/${name}_password`;
    const written = await writeFile(file, randomBytes(24).toString('hex'), { flag: 'wx' }).then(
      () => true,
      (error) => (error.code === 'EEXIST' ? false : Promise.reject(error)),
    );
    if (written) await chmod(file, 0o644);
  }
  // Without this file, no backup can ever be read again. So it is never replaced.
  const key = `${directory}/backup_key`;
  const settings = `[global]\nrepo1-cipher-pass=${randomBytes(32).toString('hex')}\n`;
  await writeFile(key, settings, { flag: 'wx' }).then(
    () => chmod(key, 0o644),
    (error) => (error.code === 'EEXIST' ? undefined : Promise.reject(error)),
  );
}

const project = 'relay-staging';
/** Two releases fit beside each other. Programs that must be known by address get a fixed one. */
const colours = {
  blue: {
    WEB_FRONT_ADDRESS: '172.31.252.3',
    CONSOLE_SUBNET: '172.31.253.0/29',
    CONSOLE_RANGE: '172.31.253.4/30',
    WEB_CONSOLE_ADDRESS: '172.31.253.2',
  },
  green: {
    WEB_FRONT_ADDRESS: '172.31.252.4',
    CONSOLE_SUBNET: '172.31.253.8/29',
    CONSOLE_RANGE: '172.31.253.12/30',
    WEB_CONSOLE_ADDRESS: '172.31.253.10',
  },
};
const other = { blue: 'green', green: 'blue' };
/** Longer than the 15 s in which a request must have arrived at the proxy. */
const settleMs = 16_000;

const common = {
  STAGING_PORT: String(port),
  RELAY_ORIGIN: address.relay.origin,
  PROVIDER_ORIGIN: address.provider.origin,
  PROVIDER_HOST: address.provider.hostname,
};
const images = (release) =>
  Object.fromEntries(
    Object.entries(release.images).map(([name, { id }]) => [`IMAGE_${name.toUpperCase()}`, id]),
  );

/** Returns what the command wrote, and fails if it does. */
async function docker(args, { env = {}, quiet = false } = {}) {
  const child = spawn('docker', args, {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'],
  });
  let text = '';
  child.stdout.on('data', (chunk) => (text += chunk));
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (code !== 0) {
    throw new Error(`docker ${args.slice(0, 6).join(' ')} failed${text && `:\n${text}`}`);
  }
  return text;
}

/** Each restore makes a new volume for the database. This file names the one in use. */
const volumeFile = `${folder}/.state/data-volume`;
const dataVolume = async () =>
  (await readFile(volumeFile, 'utf8').catch(() => `${project}_data`)).trim();

/** The proxy, the database, its backups and the sign-in provider. */
const base = async (image, args, { volume, ...options } = {}) =>
  docker(['compose', '--file', `${folder}/compose.yaml`, ...args], {
    ...options,
    env: { ...common, IMAGE_PROXY: image, DATA_VOLUME: volume ?? (await dataVolume()) },
  });
/** The programs of one release. */
const programs = (colour, release, args, options = {}) =>
  docker(
    [
      'compose',
      '--project-name',
      `${project}-${colour}`,
      '--file',
      `${folder}/release.yaml`,
    ].concat(args),
    {
      ...options,
      env: { ...common, ...colours[colour], ...images(release), COLOUR: colour },
    },
  );
/** Works without the files that started it, so it also stops what an older version started. */
const stop = (name, ...options) =>
  docker(['compose', '--project-name', name, 'down', '--remove-orphans', ...options]);

async function until(what, attempt, limitMs = 60_000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const problem = await attempt().then(
      (result) => (result ? undefined : 'not yet'),
      (error) => error.message,
    );
    if (problem === undefined) return;
    if (Date.now() > deadline) throw new Error(`${what}: ${problem}`);
    await delay(500);
  }
}

const recordOf = (colour) => `${folder}/.state/${colour}.json`;
const record = (colour, release) =>
  writeFile(recordOf(colour), `${JSON.stringify(release, null, 2)}\n`);
const running = async (name) =>
  (await docker(['compose', '--project-name', name, 'ps', '--quiet'])).trim() !== '';

/** Gives new requests to this release. The file is there or not, so there is no moment between. */
async function direct(colour, release) {
  const file = `${folder}/.state/live/green`;
  if (colour === 'green') await writeFile(file, '');
  else await rm(file, { force: true });
  // Asked inside, because the proxy may see the change a moment later.
  const ask = "fetch('http://proxy:2080').then((a) => a.text()).then((t) => console.log(t))";
  const args = ['exec', '-T', 'web', '/usr/local/bin/node', '-e', ask];
  await until(
    `the proxy to use ${colour}`,
    async () => (await programs(colour, release, args)).trim() === colour,
  );
}

/** The proxy and the database, and the certificates that the others need to check them. */
async function startBase(release) {
  const { proxy } = release.images;
  await base(proxy.id, ['build', '--quiet', 'postgres']);
  await base(proxy.id, ['up', '--detach', '--wait', '--remove-orphans', 'postgres', 'proxy']);
  const found = await base(proxy.id, [
    ...['exec', '-T', 'postgres', 'sh', '-c', 'cat "$PGDATA/server.crt"'],
  ]);
  await writeFile(`${folder}/.state/database.crt`, found);
  await until('the certificate of the proxy', async () => {
    const source = 'proxy:/data/caddy/pki/authorities/local/root.crt';
    await base(proxy.id, ['cp', source, `${folder}/.state/proxy.crt`], { quiet: true });
    return true;
  });
  // Public, and read by programs that do not run as this user.
  await chmod(`${folder}/.state/database.crt`, 0o644);
  await chmod(`${folder}/.state/proxy.crt`, 0o644);
}

/**
 * Before the new release starts, and while the old one works. Under load, a migration can fail to
 * get its lock in time. Then nothing was changed, and it tries again.
 */
async function migrate(colour, release) {
  for (let left = 2; ; left -= 1) {
    try {
      console.log(await programs(colour, release, ['run', '--rm', '--no-deps', 'migrate']));
      return;
    } catch (error) {
      if (left === 0) throw error;
      console.error(`${error.message}\nThe migration changed nothing. Trying again.`);
      await delay(2_000);
    }
  }
}

/** Starts all programs of a release, and asks its API through its console. */
async function start(colour, release) {
  // One after another. All at once would take processor time and memory from the old release, which
  // still works, until it refuses requests because its locks are held for too long.
  for (const service of ['scheduler', 'worker', 'api', 'web']) {
    await programs(colour, release, ['up', '--detach', '--wait', '--wait-timeout', '60', service]);
  }
  const ask =
    "fetch('http://127.0.0.1:3000/api/v1/me').then((a) => process.exit(Number(a.status !== 401)))";
  await programs(colour, release, ['exec', '-T', 'web', '/usr/local/bin/node', '-e', ask]);
}

/** The new release starts beside the old one, which goes on until the new one has taken over. */
async function replace(from, release) {
  const to = other[from];
  await stop(`${project}-${to}`); // Left behind if an earlier attempt was interrupted.
  try {
    await migrate(to, release);
    await start(to, release);
    await direct(to, release);
  } catch (error) {
    await direct(from, await load(recordOf(from)));
    await stop(`${project}-${to}`);
    throw new Error(`${error.message}\nThe new release was stopped. The old one still runs.`);
  }
  await record(to, release);
  console.log(`Relay ${release.version} gets all new requests. Waiting for the open ones.`);
  await delay(settleMs);
  return to;
}

async function proxyChanged(release) {
  const inspect = async (kind, id) =>
    JSON.parse(await docker([kind, 'inspect', '--format', '{{json .}}', id]));
  const id = await docker(['compose', '--project-name', project, 'ps', '--quiet', 'proxy']);
  const { Image } = await inspect('container', id.trim());
  const [now, next] = await Promise.all(
    [Image, release.images.proxy.id].map((image) => inspect('image', image)),
  );
  // The ID differs in every release, because it covers the version. The content may not.
  return JSON.stringify(now.RootFS.Layers) !== JSON.stringify(next.RootFS.Layers);
}

async function up(file) {
  const release = await load(file ?? (await build('HEAD')));
  await verify(release);
  await createSecrets();
  await mkdir(`${folder}/.state/live`, { recursive: true });
  let colour = await liveColour();
  const live = await load(recordOf(colour)).catch(() => undefined);

  if (live === undefined || !(await running(`${project}-${colour}`))) {
    await startBase(release);
    await base(release.images.proxy.id, ['up', '--detach', 'keycloak']);
    await migrate(colour, release);
    // The rest: the backups, which keep their state in a table of the schema.
    await base(release.images.proxy.id, ['up', '--detach']);
    await start(colour, release);
    await record(colour, release);
  } else if (live.version === release.version) {
    await start(colour, release); // Starts what has stopped, and leaves the rest alone.
  } else {
    colour = await replace(colour, release);
    if (await proxyChanged(release)) {
      console.log(
        'This release has another HTTPS proxy. There is only one, so it was not replaced.',
      );
      console.log('Run npm run staging:down and staging:up for that. The data is kept.');
    }
  }
  // The old release, or what an interrupted attempt left behind.
  await stop(`${project}-${other[colour]}`);
  await until(address.relay.origin, async () => (await fetchStaging('/sign-in')).status === 200);
  await until(address.provider.origin, async () => {
    const { status } = await fetchStaging(`${address.provider.origin}/realms/relay`);
    return status === 200;
  });
  console.log(`Relay ${release.version} (${colour}): ${address.relay.origin}`);
  console.log(`Sign in as demo. The password is in infra/staging/.secrets/keycloak_demo_password`);
  console.log('Your browser warns about the certificate, because only this stack trusts it.');
}

/** Rollback is an upgrade to the release before. The schema stays as it is. */
async function rollback() {
  const colour = await liveColour();
  if (!(await running(`${project}-${colour}`))) throw new Error('Staging does not run.');
  const file = recordOf(other[colour]);
  await load(file).catch(() => {
    throw new Error('No earlier release is known. Name one: staging.mjs up <release file>');
  });
  await up(file);
}

async function down() {
  await Promise.all(Object.keys(colours).map((colour) => stop(`${project}-${colour}`)));
  await stop(project);
}

/** Also the databases that a restore has left behind, which Compose does not know any more. */
async function reset() {
  await down();
  const label = `label=com.docker.compose.project=${project}`;
  const volumes = (await docker(['volume', 'ls', '--quiet', '--filter', label])).trim();
  if (volumes !== '') await docker(['volume', 'rm', ...volumes.split('\n')]);
  await rm(volumeFile, { force: true });
}

/** Runs the backup program of the stack, and shows what it says. */
async function backups(command) {
  const id = await docker(['compose', '--project-name', project, 'ps', '--quiet', 'backup']);
  if (id.trim() === '') throw new Error('Staging does not run. Start it: npm run staging:up');
  console.log((await docker(['exec', id.trim(), 'relay-backup', command])).trim());
}

const restoreOptions = {
  '--until': [/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(Z|[+-]\d\d(:?\d\d)?)$/, 'a time with its zone'],
  '--set': [/^\d{8}-\d{6}F$/, 'the name of a backup'],
};
/** Only known options in a known form, because they go on to another program. */
function readRestoreOptions(args) {
  const found = {};
  for (let index = 0; index < args.length; index += 2) {
    const [pattern, what] = restoreOptions[args[index]] ?? [];
    if (pattern === undefined) throw new Error(`unknown option ${args[index]}`);
    if (!pattern.test(args[index + 1] ?? '')) throw new Error(`${args[index]} needs ${what}`);
    found[args[index]] = args[index + 1];
  }
  return [
    ...(found['--set'] ? [`--set=${found['--set']}`] : []),
    ...(found['--until']
      ? ['--type=time', `--target=${found['--until'].replace('T', ' ').replace('Z', '+00')}`]
      : []),
    ...(found['--until'] ? ['--target-action=promote'] : []),
  ];
}

/** It applies the archived changes. The target for the whole restore is 60 minutes. */
async function recovered(ask) {
  const deadline = Date.now() + 3_600_000;
  for (;;) {
    const answer = await ask().catch(() => 'not yet');
    if (answer === 'f') return;
    const id = await docker(['compose', '--project-name', project, 'ps', '--quiet', 'postgres']);
    const restarts = ['inspect', '--format', '{{.RestartCount}}', id.trim()];
    if (id.trim() === '' || (await docker(restarts)).trim() !== '0' || Date.now() > deadline) {
      await docker(['compose', '--project-name', project, 'logs', '--tail', '20', 'postgres']).then(
        (text) => console.error(text),
      );
      throw new Error('The restored database does not start. The old one is still the one in use.');
    }
    await delay(500);
  }
}

/**
 * Puts the newest state of the backups into a new volume, and makes it the one in use. The old
 * volume stays as it is. No program of Relay may run meanwhile: after a restore, an old worker
 * could hold a fence that is given out a second time.
 */
async function restore(...args) {
  const options = readRestoreOptions(args);
  for (const name of [project, `${project}-blue`, `${project}-green`]) {
    if (await running(name)) throw new Error('Staging still runs. First: npm run staging:down');
  }
  await readFile(`${folder}/.secrets/backup_key`).catch(() => {
    throw new Error('infra/staging/.secrets/backup_key is missing. No backup can be read without.');
  });
  const { proxy } = (await load(recordOf(await liveColour()))).images;
  const volume = `${project}_data-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`;
  const into = { volume };
  await base(proxy.id, ['build', '--quiet', 'postgres']);
  await base(proxy.id, ['run', '--rm', 'restore', ...options], into);
  const sql = async (statement, settings) => {
    const ask = ['psql', '-U', 'postgres', '-d', 'relay', '-v', 'ON_ERROR_STOP=1', '-Atc'];
    const args = ['exec', '-T', 'postgres', ...ask, statement];
    return (await base(proxy.id, args, { ...into, ...settings })).trim();
  };
  try {
    await base(proxy.id, ['up', '--detach', 'postgres'], into);
    await recovered(() => sql('SELECT pg_is_in_recovery()', { quiet: true }));
    const last = await sql(
      `SELECT to_char(pg_last_xact_replay_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`,
    );
    const paused = await sql('SELECT tenant_id, run_id FROM relay.after_restore()');
    await writeFile(volumeFile, `${volume}\n`);
    const then = last === '' ? 'the time of the backup' : `${last} UTC`;
    console.log(`The database is as it was at ${then}. Everything after that is lost.`);
    if (paused !== '') {
      console.log(`These runs have a task that must not run twice, and may already have run it.`);
      console.log(`They are paused. Resume or cancel each (workspace|run):\n${paused}`);
    }
    console.log('Everybody has to sign in again. API tokens revoked after that time work again.');
    console.log('The old database is kept. Start Relay with: npm run staging:up');
  } finally {
    await stop(project);
  }
}

const [command, ...rest] = process.argv.slice(2);
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
try {
  if (command === 'up') await up(rest[0]);
  else if (command === 'rollback') await rollback();
  else if (command === 'down') await down();
  else if (command === 'backup') await backups('now');
  else if (command === 'check-backups') await backups('check');
  else if (command === 'restore') await restore(...rest);
  else if (command === 'reset' && rest[0] === '--yes') await reset();
  else if (command === 'reset') {
    throw new Error(
      'This deletes the staging database and ALL its backups. Run: node scripts/staging.mjs reset --yes',
    );
  } else {
    console.error(
      'usage: node scripts/staging.mjs up [release file] | rollback | down | reset --yes |\n' +
        '  backup | check-backups | restore [--until <time>] [--set <backup>]',
    );
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
