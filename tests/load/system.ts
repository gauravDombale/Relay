import assert from 'node:assert/strict';
import type { TestDatabaseOptions } from '@relay/test-support';
import { TestEngine, waitFor } from '../support/engine.ts';
import {
  environment,
  freePort,
  startProcess,
  type RunningProcess,
  type Service,
} from '../support/processes.ts';

export interface Program {
  readonly name: string;
  readonly service: Service;
  /** Where it can be reached, and where it shows its metrics. */
  readonly origin: string;
  readonly metrics: string;
  readonly process: RunningProcess;
}

/** The real programs on a new, empty database: 1 API, 2 schedulers and some workers. */
export class System {
  readonly engine: TestEngine;
  readonly programs: Program[] = [];

  private constructor(engine: TestEngine) {
    this.engine = engine;
  }

  /** `prepare` is called before the programs start. */
  static async start(
    workers: number,
    database: TestDatabaseOptions = {},
    prepare: (engine: TestEngine) => Promise<void> = () => Promise.resolve(),
  ): Promise<System> {
    const system = new System(await TestEngine.start({ database }));
    try {
      await prepare(system.engine);
      await system.#launch('api', 1);
      await Promise.all([1, 2].map((number) => system.#launch('scheduler', number)));
      await Promise.all(
        Array.from({ length: workers }, (_, index) => system.#launch('worker', index + 1)),
      );
      system.programs.sort((a, b) => a.name.localeCompare(b.name));
      return system;
    } catch (error) {
      await system.stop();
      throw error;
    }
  }

  get origin(): string {
    return this.programs.find(({ service }) => service === 'api')?.origin ?? assert.fail();
  }

  async #launch(service: Service, number: number): Promise<void> {
    const port = await freePort();
    const metricsPort = service === 'api' ? await freePort() : port;
    const process = startProcess(service, {
      ...environment(this.engine.api.database, service, port),
      LOG_LEVEL: 'warn',
      // The generator is one address that sends what many clients would.
      ...(service === 'api' && {
        METRICS_PORT: String(metricsPort),
        REQUESTS_PER_MINUTE: '1000000',
      }),
    });
    const origin = `http://127.0.0.1:${port}`;
    const metrics = `http://127.0.0.1:${metricsPort}/metrics`;
    this.programs.push({ name: `${service}-${number}`, service, origin, metrics, process });
    await waitFor(`the ${service} to become ready`, async () => {
      assert.equal(process.child.exitCode, null, process.output());
      const answer = await fetch(`${origin}/health/ready`).catch(() => undefined);
      return answer?.status === 200 || undefined;
    });
  }

  /** Each program must still run, and may not have found a contradiction in the database. */
  assertHealthy(): void {
    for (const { name, process } of this.programs) {
      assert.equal(
        process.child.exitCode,
        null,
        `${name} ended: ${process.output().slice(-2_000)}`,
      );
      assert.ok(!process.output().includes('inconsistent state'), process.output().slice(-2_000));
    }
  }

  async stop(): Promise<void> {
    for (const { process } of this.programs) process.child.kill('SIGTERM');
    await Promise.all(this.programs.map(({ process }) => process.exited));
    await this.engine.stop();
  }
}
