import { ConfigError, loadSchedulerConfig } from '@relay/config';
import {
  createPool,
  createRecoveryQueue,
  createRetention,
  createScheduleQueue,
  isDatabaseReady,
  observePool,
} from '@relay/persistence';
import {
  createLogger,
  createReadiness,
  Metrics,
  runService,
  startHealthServer,
  Tracing,
} from '@relay/telemetry';
import { Scheduler } from './scheduler.ts';

try {
  const config = loadSchedulerConfig(process.env);
  const logger = createLogger({
    service: 'scheduler',
    level: config.logLevel,
    version: config.version,
  });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-scheduler', logger);
      const metrics = new Metrics();
      metrics.observeProcess(config.version);
      const tracing = new Tracing({
        service: 'scheduler',
        ...config.traces,
        version: config.version,
        logger,
        metrics,
      });
      observePool(pool, metrics);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const health = await startHealthServer({ ...config.http, probe: readiness.probe, metrics });
      logger.info({ port: health.port }, 'health endpoint listening');
      const scheduler = new Scheduler({
        ...config,
        logger,
        metrics,
        tracing,
        queue: createRecoveryQueue(pool),
        schedules: createScheduleQueue(pool),
        store: createRetention(pool),
      });
      scheduler.start();
      return {
        stop: async () => {
          readiness.drain();
          await scheduler.stop();
          await health.close();
          await pool.end();
          await tracing.stop();
        },
      };
    },
  });
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  createLogger({ service: 'scheduler', level: 'info' }).fatal(
    { problems: error.problems },
    'invalid configuration',
  );
  process.exitCode = 1;
}
