// Builds all images from one commit, and records exactly which images they are:
//   node scripts/release.mjs build [commit]
//   node scripts/release.mjs verify <release file>
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const names = ['api', 'scheduler', 'worker', 'migrate', 'web', 'proxy'];
/** The program of an image. It must be there, or the image was not read completely. */
const programOf = (name) => `usr/local/bin/${name === 'proxy' ? 'caddy' : 'node'}`;
const run = promisify(execFile);
const output = async (program, args, options = {}) =>
  (await run(program, args, { maxBuffer: 64 * 1024 * 1024, ...options })).stdout.trim();
const refuse = (message) => {
  throw new Error(message);
};

async function inspect(image) {
  const [found] = JSON.parse(await output('docker', ['image', 'inspect', image]));
  return found;
}

/** The paths in an image, read without starting it. */
async function filesIn(image, program) {
  const container = await output('docker', ['create', '--network', 'none', image]);
  try {
    const copy = spawn('docker', ['export', container], { stdio: ['ignore', 'pipe', 'inherit'] });
    const list = spawn('tar', ['-tf', '-'], { stdio: ['pipe', 'pipe', 'inherit'] });
    // Not an error: tar stops at the end mark, before the padding that follows it.
    pipeline(copy.stdout, list.stdin).catch(() => undefined);
    const [names, [code]] = await Promise.all([text(list.stdout), once(list, 'exit')]);
    const paths = names.trim().split('\n');
    // An image that was read in part would look clean.
    if (code !== 0 || !paths.includes(program)) refuse(`cannot read ${image}`);
    return paths;
  } finally {
    await run('docker', ['rm', container]);
  }
}

const forbidden = [
  [/dev-login/, 'the development login'],
  [/^(usr\/)?bin\/(ba|da)?sh$/, 'a shell'],
  [/test-support|^relay\/(apps|packages)\/((?!node_modules\/).)*\.test\.[jt]s$/, 'test code'],
  [/(^|\/)(\.env|\.secrets|\.git)(\/|$)/, 'local settings'],
];

/** Is this the image that was released? Quick, so all images are asked before one is read. */
async function identityProblems(name, release) {
  const { id } = release.images[name] ?? {};
  if (typeof id !== 'string') return [`${name}: not in the release file`];
  const tag = `relay/${name}:${release.version}`;
  const image = await inspect(tag).catch(() => undefined);
  if (image === undefined) return [`${name}: ${tag} is not on this computer`];
  if (image.Id !== id) return [`${name}: ${tag} is not the image that was released`];
  if (image.Config.Labels?.['org.opencontainers.image.revision'] !== release.commit) {
    return [`${name}: was built from another commit`];
  }
  return [];
}

/** May it be deployed? */
async function contentProblems(name, release) {
  const { id } = release.images[name];
  const { User: user, Env: env = [] } = (await inspect(id)).Config;
  const problems = [];
  if (!env.includes(`RELAY_VERSION=${release.version}`)) {
    problems.push(`${name}: does not know its version`);
  }
  if (user !== 'nonroot') problems.push(`${name}: runs as ${user || 'root'}`);
  const files = await filesIn(id, programOf(name));
  for (const [pattern, what] of forbidden) {
    const file = files.find((path) => pattern.test(path));
    if (file !== undefined) problems.push(`${name}: contains ${what} (${file})`);
  }
  return problems;
}

export async function verify(release) {
  for (const check of [identityProblems, contentProblems]) {
    const problems = (await Promise.all(names.map((name) => check(name, release)))).flat();
    if (problems.length > 0) refuse(`release refused:\n  ${problems.join('\n  ')}`);
  }
}

export async function build(revision) {
  const commit = await output('git', [
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${revision}^{commit}`,
  ]);
  const version = commit.slice(0, 12);
  const file = `artifacts/releases/${version}.json`;
  // A release never changes. Building its images again would give them other IDs.
  const existing = await readFile(file, 'utf8').catch(() => undefined);
  if (existing !== undefined) {
    await verify(JSON.parse(existing));
    return file;
  }
  // Copied from the commit, so that a change in this folder that nobody committed stays out.
  const source = await mkdtemp(join(tmpdir(), 'relay-release-'));
  try {
    const archive = join(source, 'source.tar');
    await run('git', ['archive', '--output', archive, commit]);
    await run('tar', ['-xf', archive, '-C', source]);
    await rm(archive);
    await run(
      'docker',
      ['buildx', 'bake', '--file', 'infra/docker/release.hcl', '--load', '--provenance=false'],
      {
        cwd: source,
        env: { ...process.env, VERSION: version, COMMIT: commit },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } finally {
    await rm(source, { recursive: true });
  }
  const ids = await Promise.all(
    names.map(async (name) => (await inspect(`relay/${name}:${version}`)).Id),
  );
  const release = {
    version,
    commit,
    createdAt: new Date().toISOString(),
    images: Object.fromEntries(names.map((name, i) => [name, { id: ids[i] }])),
  };
  await verify(release);
  await mkdir('artifacts/releases', { recursive: true });
  await writeFile(file, `${JSON.stringify(release, null, 2)}\n`);
  return file;
}

export const load = async (file) => JSON.parse(await readFile(file, 'utf8'));

async function main([command, argument]) {
  if (command === 'build') {
    console.log(await build(argument ?? 'HEAD'));
  } else if (command === 'verify' && argument !== undefined) {
    const release = await load(argument);
    await verify(release);
    console.log(`release ${release.version}: all ${names.length} images are the released ones`);
  } else {
    console.error('usage: node scripts/release.mjs build [commit] | verify <release file>');
    process.exitCode = 2;
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.stderr?.trim() || error.message);
    process.exitCode = 1;
  });
}
