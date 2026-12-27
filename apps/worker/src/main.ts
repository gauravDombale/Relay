import { randomUUID } from 'node:crypto';
import { ConfigError, loadWorkerConfig } from '@relay/config';
import { createPool, createWorkQueue, isDatabaseReady, observePool } from '@relay/persistence';
import { createRegistry } from '@relay/task-sdk';
import {
  createLogger,
  createReadiness,
  Metrics,
  runService,
  startHealthServer,
} from '@relay/telemetry';
import { demoHandlers } from './handlers/demo.ts';
import { Worker } from './worker.ts';

try {
  const config = loadWorkerConfig(process.env);
  // New for every start, so a restarted process can never act as its predecessor.
  const workerId = randomUUID();
  const logger = createLogger({
    service: 'worker',
    level: config.logLevel,
    instanceId: workerId,
  });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-worker', logger);
      const metrics = new Metrics();
      metrics.observeProcess();
      observePool(pool, metrics);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const health = await startHealthServer({ ...config.http, probe: readiness.probe, metrics });
      logger.info({ port: health.port }, 'health endpoint listening');
      const worker = new Worker({
        ...config,
        workerId,
        logger,
        metrics,
        queue: createWorkQueue(pool),
        registry: createRegistry(demoHandlers),
      });
      worker.start();
      return {
        stop: async () => {
          readiness.drain();
          await worker.stop();
          await health.close();
          await pool.end();
        },
      };
    },
  });
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  createLogger({ service: 'worker', level: 'info' }).fatal(
    { problems: error.problems },
    'invalid configuration',
  );
  process.exitCode = 1;
}
