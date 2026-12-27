import { ConfigError, loadSchedulerConfig } from '@relay/config';
import { createPool, createRecoveryQueue, isDatabaseReady } from '@relay/persistence';
import { createLogger, createReadiness, runService, startHealthServer } from '@relay/telemetry';
import { Scheduler } from './scheduler.ts';

try {
  const config = loadSchedulerConfig(process.env);
  const logger = createLogger({ service: 'scheduler', level: config.logLevel });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-scheduler', logger);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const health = await startHealthServer({ ...config.http, probe: readiness.probe });
      logger.info({ port: health.port }, 'health endpoint listening');
      const scheduler = new Scheduler({ ...config, logger, queue: createRecoveryQueue(pool) });
      scheduler.start();
      return {
        stop: async () => {
          readiness.drain();
          await scheduler.stop();
          await health.close();
          await pool.end();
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
