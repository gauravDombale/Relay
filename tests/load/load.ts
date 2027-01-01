import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestEngine } from '../support/engine.ts';
import { describeComputer } from './computer.ts';
import { measure, nodes, storage, taskMs } from './scenario.ts';
import { System } from './system.ts';

// A short load check with real programs. Everything shares one computer, including this
// generator, so the numbers show regressions. They do not prove the targets in docs/product.md.
//
// It fails if an accepted run is lost, or is not finished correctly. It does not fail for being
// slow, because that depends on the computer. `npm run benchmark` measures longer and repeats.

const setting = (name: string, fallback: number): number => {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value > 0, `${name} must be a positive integer`);
  return value;
};
const seconds = setting('LOAD_SECONDS', 15);
const rate = setting('LOAD_RATE', 50);
const workers = setting('LOAD_WORKERS', 4);

const print = (line: string): void => void process.stdout.write(`${line}\n`);

/** One heartbeat after another, before the workers start. */
async function heartbeatCost(engine: TestEngine): Promise<void> {
  const worker = randomUUID();
  await engine.runs(await engine.tenant(), [{ id: 'a' }]);
  const [task] = await engine.claim(worker, 1);
  assert.ok(task);
  const count = 1_000;
  const before = await storage(engine);
  const beganAt = performance.now();
  for (let index = 0; index < count; index += 1) {
    assert.equal((await engine.queue.heartbeat(worker, task, 30_000)).result, 'EXTENDED');
  }
  const ms = (performance.now() - beganAt) / count;
  const bytes = ((await storage(engine)).wal - before.wal) / count;
  await engine.succeed(worker, task);
  print(`one heartbeat: ${ms.toFixed(2)} ms and ${Math.round(bytes)} bytes of write-ahead log\n`);
}

const { processor, memoryGb, node } = await describeComputer();
print(`${processor}, ${memoryGb} GB, Node ${node}`);
print(
  `${rate} runs/s for ${seconds} s, ${nodes.length} tasks of ${taskMs} ms per run, ` +
    `${workers} workers, 2 schedulers, 1 API\n`,
);
const system = await System.start(workers, {}, heartbeatCost);
try {
  for (const tenants of [1, 50]) {
    const found = await measure(system, { tenants, rate, seconds, warmUpSeconds: 0 });
    const times = ({ p50, p95, p99 }: typeof found.startMs) => `${p50} / ${p95} / ${p99}`;
    const lines = {
      tenants,
      'accepted starts/s': found.acceptedPerSecond,
      'refused or not sent': JSON.stringify(found.refused),
      'start ms p50/p95/p99': times(found.startMs),
      'tasks/s': found.tasksPerSecond,
      'dispatch ms p50/p95/p99': times(found.dispatchMs),
      'tasks per claim': found.tasksPerClaim,
      'mean claim ms': found.meanClaimMs,
      'estimated mean lock wait ms': found.estimatedLockWaitMs,
      'KB stored per run': found.storedKbPerRun,
      'KB of write-ahead log per run': found.walKbPerRun,
      'repeated attempts': found.repeatedAttempts,
    };
    for (const [name, value] of Object.entries(lines)) print(`${name.padEnd(34)} ${value}`);
    for (const warning of found.warnings) print(`warning: ${warning}`);
    print('');
  }
  print('Every accepted run finished, and every counter agrees with its rows.');
} finally {
  await system.stop();
}
