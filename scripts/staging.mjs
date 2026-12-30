// Runs a release with production settings on this computer:
//   node scripts/staging.mjs up [release file] | down | reset --yes
// Without a file, it uses the release of the last commit, and builds that if needed.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build, load, verify } from './release.mjs';
import { address, fetchStaging, folder, port } from './staging-client.mjs';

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
}

let settings = {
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
async function compose(args, { quiet = false } = {}) {
  const child = spawn('docker', ['compose', '--file', `${folder}/compose.yaml`, ...args], {
    env: { ...process.env, ...settings },
    stdio: ['ignore', 'pipe', quiet ? 'ignore' : 'inherit'],
  });
  let text = '';
  child.stdout.on('data', (chunk) => (text += chunk));
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  if (code !== 0) throw new Error(`docker compose ${args[0]} failed${text && `:\n${text}`}`);
  return text;
}

async function until(what, attempt) {
  const deadline = Date.now() + 60_000;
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

async function up(file) {
  const release = await load(file ?? (await build('HEAD')));
  await verify(release);
  settings = { ...settings, ...images(release) };
  await createSecrets();
  await mkdir(`${folder}/.state`, { recursive: true });

  // These two create the certificates that the others need to check them.
  await compose(['up', '--detach', '--wait', 'postgres', 'proxy']);
  const found = await compose(['exec', '-T', 'postgres', 'sh', '-c', 'cat "$PGDATA/server.crt"']);
  await writeFile(`${folder}/.state/database.crt`, found);
  await until('the certificate of the proxy', async () => {
    const source = 'proxy:/data/caddy/pki/authorities/local/root.crt';
    await compose(['cp', source, `${folder}/.state/proxy.crt`], { quiet: true });
    return true;
  });
  // Public, and read by programs that do not run as this user.
  await chmod(`${folder}/.state/database.crt`, 0o644);
  await chmod(`${folder}/.state/proxy.crt`, 0o644);

  console.log(await compose(['run', '--rm', 'migrate']));
  await compose(['up', '--detach', '--wait', '--wait-timeout', '180', '--remove-orphans']);
  await until(address.relay.origin, async () => (await fetchStaging('/sign-in')).status === 200);
  await writeFile(`${folder}/.state/release.json`, JSON.stringify(release, null, 2));
  console.log(`Relay ${release.version}: ${address.relay.origin}`);
  console.log(`Sign in as demo. The password is in infra/staging/.secrets/keycloak_demo_password`);
  console.log('Your browser warns about the certificate, because only this stack trusts it.');
}

/** Compose wants a value for every setting, also when it only stops containers. */
async function stop(...options) {
  const current = await readFile(`${folder}/.state/release.json`, 'utf8').catch(() => undefined);
  const unknown = { images: Object.fromEntries(['proxy'].map((name) => [name, { id: 'none' }])) };
  settings = { ...settings, ...images(current === undefined ? unknown : JSON.parse(current)) };
  await compose(['--profile', 'migrate', 'down', '--remove-orphans', ...options]);
}

const [command, argument] = process.argv.slice(2);
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
try {
  if (command === 'up') {
    await up(argument).catch((error) => {
      // Compose cannot change a network that running containers use, and leaves them without it.
      const hint = 'If compose.yaml changed, run npm run staging:down first. The data is kept.';
      throw new Error(`${error.message}\n${hint}`);
    });
  } else if (command === 'down') await stop();
  else if (command === 'reset' && argument === '--yes') await stop('--volumes');
  else if (command === 'reset') {
    throw new Error('This deletes the staging database. Run: node scripts/staging.mjs reset --yes');
  } else {
    console.error('usage: node scripts/staging.mjs up [release file] | down | reset --yes');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
