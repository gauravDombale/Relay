import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

interface Release {
  readonly version: string;
  readonly commit: string;
  readonly images: Record<string, { id: string }>;
}
const execute = promisify(execFile);
/** Never throws, because most tests are about a refusal. */
const run = async (program: string, args: readonly string[], cwd?: string) => {
  try {
    const { stdout, stderr } = await execute(program, args, { cwd, maxBuffer: 1e8 });
    return { code: 0, text: stdout + stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, text: failed.stdout + failed.stderr };
  }
};

/** A copy of the last commit, with a change that nobody committed. */
let folder: string;
let file: string;
let release: Release;
const tag = (name: string) => `relay/${name}:${release.version}`;
const verify = (path = file) => run('node', ['scripts/release.mjs', 'verify', path], folder);

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'relay-release-test-'));
  const cloned = await run('git', ['clone', '--quiet', process.cwd(), folder]);
  assert.equal(cloned.code, 0, cloned.text);
  // A commit of its own, so that no image of a real release is replaced.
  const author = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid'];
  const mark = ['commit', '--quiet', '--allow-empty', '--message', `test ${folder}`];
  assert.equal((await run('git', [...author, ...mark], folder)).code, 0);
  await writeFile(join(folder, 'apps/api/src/uncommitted.ts'), 'export const planted = 1;\n');
  const built = await run('node', ['scripts/release.mjs', 'build'], folder);
  assert.equal(built.code, 0, built.text);
  file = built.text.trim();
  release = JSON.parse(await readFile(join(folder, file), 'utf8')) as Release;
});
after(async () => {
  await run('docker', ['image', 'rm', '--force', ...Object.keys(release.images).map(tag)]);
  await rm(folder, { recursive: true, force: true });
});

describe('a release', () => {
  it('has the images of one commit, and names them exactly', async () => {
    const head = await run('git', ['rev-parse', 'HEAD'], folder);
    assert.equal(release.commit, head.text.trim());
    assert.equal(release.version, release.commit.slice(0, 12));
    assert.deepEqual(Object.keys(release.images), [
      'api',
      'scheduler',
      'worker',
      'migrate',
      'web',
      'proxy',
    ]);
    const verified = await verify();
    assert.equal(verified.code, 0, verified.text);
  });

  it('is not built a second time', async () => {
    const again = await run('node', ['scripts/release.mjs', 'build'], folder);
    assert.equal(again.text.trim(), file, again.text);
    assert.deepEqual(JSON.parse(await readFile(join(folder, file), 'utf8')), release);
  });

  it('contains nothing that was not committed', async () => {
    const script = "console.log(require('node:fs').readdirSync('/relay/apps/api/dist').join())";
    const inside = ['run', '--rm', '--network', 'none', '--entrypoint', '/usr/local/bin/node'];
    const { code, text } = await run('docker', [...inside, tag('api'), '-e', script]);
    assert.equal(code, 0, text);
    assert.match(text, /server\.js/);
    assert.doesNotMatch(text, /uncommitted/);
  });

  it('is refused when an image was replaced, is missing, or has another origin', async (t) => {
    // The same tag, another image: what an attacker or a careless build would do.
    const changed = (change: (copy: Release) => void) => {
      const copy = structuredClone(release);
      change(copy);
      return copy;
    };
    const { api, worker } = release.images;
    assert.ok(api && worker);
    const cases: [string, Release, RegExp][] = [
      ['replaced', changed((r) => (r.images['api'] = worker)), /api: .*not the image/],
      ['unnamed', changed((r) => delete r.images['web']), /web: not in the release file/],
      ['elsewhere', { ...release, version: '000000000000' }, /migrate: .* is not on this computer/],
      ['origin', { ...release, commit: '0'.repeat(40) }, /worker: was built from another commit/],
    ];
    for (const [name, content, message] of cases) {
      const path = join(folder, `${name}.json`);
      await writeFile(path, JSON.stringify(content));
      const refused = await verify(path);
      assert.equal(refused.code, 1, name);
      assert.match(refused.text, message);
    }

    const planted = await mkdtemp(join(tmpdir(), 'relay-planted-'));
    t.after(() => rm(planted, { recursive: true }));
    await writeFile(join(planted, 'dev-login.js'), '');
    await cp(process.execPath, join(planted, 'sh'));
    await writeFile(
      join(planted, 'Dockerfile'),
      `FROM ${tag('api')}\nCOPY dev-login.js /relay/apps/api/dist/auth/\nCOPY sh /bin/sh\nUSER root\n`,
    );
    const name = `relay/api:planted-${release.version}`;
    const made = await run('docker', ['build', '--quiet', '--tag', name, planted]);
    assert.equal(made.code, 0, made.text);
    t.after(() => run('docker', ['image', 'rm', '--force', name]));
    const id = await run('docker', ['image', 'inspect', '--format', '{{.Id}}', name]);
    const original = tag('api');
    const first = api.id;
    t.after(() => run('docker', ['tag', first, original]));
    await run('docker', ['tag', name, original]);
    assert.match((await verify()).text, /api: .*not the image that was released/);
    // Even a release file that was changed with it does not help.
    const path = join(folder, 'planted.json');
    await writeFile(
      path,
      JSON.stringify(changed((r) => (r.images['api'] = { id: id.text.trim() }))),
    );
    const { code, text } = await verify(path);
    assert.equal(code, 1);
    assert.match(text, /runs as root/);
    assert.match(text, /contains the development login/);
    assert.match(text, /contains a shell/);
  });
});

describe('the programs of a release', () => {
  const start = (name: string, settings: Record<string, string>) =>
    run('docker', [
      ...['run', '--rm', '--network', 'none', '--read-only'],
      ...Object.entries(settings).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
      tag(name),
    ]);
  const production = { NODE_ENV: 'production', DB_HOST: 'nowhere.invalid', DB_PASSWORD: 'made-up' };

  it('refuse the development login in production, and do not have it anywhere else', async () => {
    const signIn = {
      DEV_LOGIN: 'enabled',
      PUBLIC_ORIGIN: 'https://relay.test',
      OIDC_ISSUER: 'https://issuer.test',
      OIDC_CLIENT_ID: 'relay',
      OIDC_CLIENT_SECRET: 'made-up',
    };
    const refused = await start('api', { ...production, ...signIn });
    assert.equal(refused.code, 1);
    assert.match(refused.text, /DEV_LOGIN cannot be enabled in production/);
    const missing = await start('api', {
      ...production,
      ...signIn,
      NODE_ENV: 'development',
      DB_TLS: 'disable',
    });
    assert.notEqual(missing.code, 0);
    assert.match(missing.text, /Cannot find module .*dev-login/);
  });

  it('say which release they are', async () => {
    const failed = await start('migrate', production);
    assert.equal(failed.code, 1);
    assert.doesNotMatch(failed.text, /RELAY_VERSION/); // The image brought it.
    for (const name of Object.keys(release.images)) {
      const found = await run('docker', ['image', 'inspect', tag(name)]);
      assert.ok(found.text.includes(`"RELAY_VERSION=${release.version}"`), name);
    }
  });
});
