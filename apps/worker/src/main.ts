import { randomUUID } from 'node:crypto';
import { ConfigError, loadWorkerConfig } from '@relay/config';
import {
  createDemoProvider,
  createPool,
  createWorkQueue,
  isDatabaseReady,
  observePool,
} from '@relay/persistence';
import { createRegistry } from '@relay/task-sdk';
import {
  createLogger,
  createReadiness,
  Metrics,
  runService,
  startHealthServer,
  Tracing,
} from '@relay/telemetry';
import { demoHandlers, providerHandlers } from './handlers/index.ts';
import { Worker } from './worker.ts';

try {
  const config = loadWorkerConfig(process.env);
  // New for every start, so a restarted process can never act as its predecessor.
  const workerId = randomUUID();
  const logger = createLogger({
    service: 'worker',
    level: config.logLevel,
    version: config.version,
    instanceId: workerId,
  });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-worker', logger);
      // Small and separate, so that slow provider calls never hold up heartbeats and results.
      const providerPool = createPool(
        { ...config.database, poolMax: 2 },
        'relay-demo-provider',
        logger,
      );
      const metrics = new Metrics();
      metrics.observeProcess(config.version);
      const tracing = new Tracing({
        service: 'worker',
        ...config.traces,
        version: config.version,
        logger,
        metrics,
      });
      observePool(pool, metrics);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const health = await startHealthServer({ ...config.http, probe: readiness.probe, metrics });
      logger.info({ port: health.port }, 'health endpoint listening');
      const worker = new Worker({
        ...config,
        workerId,
        logger,
        metrics,
        tracing,
        queue: createWorkQueue(pool),
        registry: createRegistry([
          ...demoHandlers,
          ...providerHandlers(createDemoProvider(providerPool)),
        ]),
      });
      worker.start();
      return {
        stop: async () => {
          readiness.drain();
          await worker.stop();
          await health.close();
          await providerPool.end();
          await pool.end();
          await tracing.stop();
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
