// Runs the tests of the version before the newest migration on today's schema:
//   node scripts/previous.mjs
// During an upgrade and after a rollback, that version works on a schema that it does not know.
import { execFile, spawn } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const folder = 'packages/persistence/migrations';
const output = async (program, args) =>
  (await promisify(execFile)(program, args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();

/** Shows what the command writes, and returns its exit code. */
const npm = (args, cwd) =>
  new Promise((resolve, reject) => {
    spawn('npm', args, { cwd, stdio: 'inherit' }).once('error', reject).once('close', resolve);
  });

/** A migration that was applied somewhere never changes, or two databases would differ. */
async function changedMigrations(copy) {
  const old = await readdir(join(copy, folder));
  const same = await Promise.all(
    old.map(async (name) => {
      const now = await readFile(join(folder, name), 'utf8').catch(() => undefined);
      return now === (await readFile(join(copy, folder, name), 'utf8'));
    }),
  );
  return old.filter((_, index) => !same[index]);
}

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const copy = await mkdtemp(join(tmpdir(), 'relay-previous-'));
try {
  if ((await output('git', ['rev-parse', '--is-shallow-repository'])) === 'true') {
    throw new Error('This needs the whole history: git fetch --unshallow');
  }
  const newest = (await readdir(folder)).sort().at(-1);
  const added = await output('git', [
    ...['log', '--diff-filter=A', '--max-count=1', '--format=%H', '--', `${folder}/${newest}`],
  ]);
  // A migration that is not committed yet comes after the last commit.
  const previous = await output('git', ['rev-parse', added === '' ? 'HEAD' : `${added}^`]);
  console.log(`version ${previous.slice(0, 12)} on the schema of ${newest}`);
  const archive = join(copy, 'source.tar');
  await output('git', ['archive', '--output', archive, previous]);
  await output('tar', ['-xf', archive, '-C', copy]);
  await rm(archive);
  const changed = await changedMigrations(copy);
  if (changed.length > 0) throw new Error(`published migrations changed: ${changed.join(', ')}`);
  await cp(folder, join(copy, folder), { recursive: true });

  // Until migration 21, a test asserted that its own newest migration is the last one that exists.
  // It asks for the same without that. No other line of the old version is touched.
  const file = join(copy, 'tests/integration/database.test.ts');
  const source = await readFile(file, 'utf8');
  await writeFile(
    file,
    source.replace(
      'assert.equal(results.flat().at(-1), requiredMigration)',
      'assert.ok(results.flat().includes(requiredMigration))',
    ),
  );

  // Its own packages, exactly as it was released.
  if ((await npm(['ci', '--prefer-offline', '--no-audit', '--no-fund'], copy)) !== 0) {
    throw new Error('its packages cannot be installed');
  }
  process.exitCode = await npm(['run', 'test:integration'], copy);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await rm(copy, { recursive: true, force: true });
}
