import { execFile } from 'node:child_process';
import { cpus, release, totalmem } from 'node:os';
import { promisify } from 'node:util';
import { swappedBytes } from './statistics.ts';

const run = async (program: string, ...args: string[]) =>
  (await promisify(execFile)(program, args)).stdout.trim();
const lines = (text: string) => (text === '' ? 0 : text.split('\n').length);
const isMac = process.platform === 'darwin';

/** What the results depend on. Nothing in it names the computer or its owner. */
export async function describeComputer() {
  const [commit, changes, docker, all, own] = await Promise.all([
    run('git', 'rev-parse', '--short=12', 'HEAD'),
    run('git', 'status', '--porcelain', '--', 'apps', 'packages', 'tests/load', 'infra'),
    run('docker', 'info', '--format', '{{.ServerVersion}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes'),
    run('docker', 'ps', '--quiet'),
    // Left for some seconds by an earlier test, to clean up after it.
    run('docker', 'ps', '--quiet', '--filter', 'label=org.testcontainers'),
  ]);
  return {
    commit,
    uncommittedChanges: changes !== '',
    processor: `${cpus()[0]?.model ?? 'unknown'}, ${cpus().length} CPUs`,
    memoryGb: Math.round(totalmem() / 2 ** 30),
    system: `${process.platform} ${release()}`,
    node: process.version,
    docker,
    otherContainers: lines(all) - lines(own),
  };
}

export const onBattery = async (): Promise<boolean> =>
  isMac && (await run('pmset', '-g', 'batt')).includes('Battery Power');

/** Bytes moved between memory and disk since the computer started. Known on macOS only. */
export const swapped = async (): Promise<number> =>
  isMac ? swappedBytes(await run('vm_stat')) : 0;

/** Call the result to learn which share of all processors was busy since. */
export function watchProcessor(): () => number {
  const read = () => {
    const total = { all: 0, idle: 0 };
    for (const { times } of cpus()) {
      total.all += Object.values(times).reduce((sum, time) => sum + time, 0);
      total.idle += times.idle;
    }
    return total;
  };
  const before = read();
  return () => {
    const now = read();
    return 1 - (now.idle - before.idle) / Math.max(1, now.all - before.all);
  };
}
