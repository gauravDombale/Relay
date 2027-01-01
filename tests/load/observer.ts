import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { metric, processUse } from './statistics.ts';
import type { System } from './system.ts';

interface Reading {
  readonly at: number;
  /** Seconds of processor time, and memory in MB, of each program and the database. */
  readonly cpu: Readonly<Record<string, number>>;
  readonly memory: Readonly<Record<string, number>>;
}

const mb = (bytes: number) => Math.round(bytes / 2 ** 20);

async function read(system: System): Promise<Reading> {
  const cpu: Record<string, number> = {};
  const memory: Record<string, number> = {};
  const database = async () => {
    const files = ['cpu.stat', 'memory.current'].map((name) => `/sys/fs/cgroup/${name}`);
    const { output } = await system.engine.api.database.container.exec(['cat', ...files]);
    const lines = output.trim().split('\n');
    cpu['database'] = metric(output, 'usage_usec') / 1e6;
    memory['database'] = mb(Number(lines.at(-1)));
  };
  // Asked from the operating system, so that watching gives the programs nothing to do.
  const programs = async () => {
    const ids = system.programs.map(({ process }) => String(process.child.pid));
    const ps = await promisify(execFile)('ps', ['-o', 'pid=,time=,rss=', '-p', ids.join(',')]);
    const use = processUse(ps.stdout);
    for (const { name, process } of system.programs) {
      const found = use.get(process.child.pid ?? NaN);
      if (found === undefined) throw new Error(`${name} does not run any more`);
      cpu[name] = found.cpu;
      memory[name] = mb(found.memory);
    }
  };
  await Promise.all([database(), programs()]);
  const { user, system: kernel } = process.cpuUsage();
  cpu['generator'] = (user + kernel) / 1e6;
  memory['generator'] = mb(process.memoryUsage.rss());
  return { at: performance.now(), cpu, memory };
}

/** Watches what every program and the database do, until it is asked for the result. */
export async function observe(system: System, pauseMs = 5_000) {
  const client = await system.engine.api.database.observer();
  let observing = true;
  const readings: Reading[] = [await read(system)];
  const waits: Record<string, number> = {};
  let samples = 0;
  let waitingForLock = 0;

  /** What the connections of Relay do at this moment, 10 times per second. */
  const sample = async () => {
    while (observing) {
      const found = await client.query<{ event: string; count: number }>(
        `SELECT coalesce(wait_event_type || ': ' || wait_event, 'working') AS event,
           count(*)::integer AS count
         FROM pg_stat_activity WHERE state = 'active' AND usename LIKE 'relay_%' GROUP BY 1`,
      );
      samples += 1;
      for (const { event, count } of found.rows) {
        waits[event] = (waits[event] ?? 0) + count;
        if (event.startsWith('Lock: ')) waitingForLock += count;
      }
      await delay(100);
    }
  };
  const stopped = new AbortController();
  const follow = async () => {
    while (observing) {
      await delay(pauseMs, undefined, { signal: stopped.signal }).catch(() => undefined);
      readings.push(await read(system));
    }
  };
  const working = Promise.all([sample(), follow()]);
  // Reported by stop(). Without this, a failure before that would end the whole process.
  working.catch(() => undefined);

  return async () => {
    observing = false;
    stopped.abort();
    try {
      await working;
    } finally {
      await client.end();
    }
    const [first, last] = [readings[0], readings.at(-1)];
    if (first === undefined || last === undefined) throw new Error('nothing was observed');
    const between = (a: Reading, b: Reading) =>
      Object.fromEntries(
        Object.keys(b.cpu)
          .sort()
          .map((name) => {
            const used = (b.cpu[name] ?? NaN) - (a.cpu[name] ?? NaN);
            return [name, Math.round((used / ((b.at - a.at) / 1_000)) * 100) / 100];
          }),
      );
    return {
      /** Mean number of processors in use. */
      processors: between(first, last),
      memoryMb: last.memory,
      /** Mean number of connections in each state. */
      connections: Object.fromEntries(
        Object.entries(waits)
          .map(([event, count]) => [event, Math.round((count / samples) * 1_000) / 1_000] as const)
          .sort(([, a], [, b]) => b - a),
      ),
      meanWaitingForLock: waitingForLock / samples,
      series: readings.slice(1).map((reading, index) => ({
        second: Math.round((reading.at - first.at) / 1_000),
        processors: between(readings[index] ?? first, reading),
        memoryMb: reading.memory,
      })),
    };
  };
}
