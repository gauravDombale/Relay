import { ConfigError, loadServiceConfig } from '@relay/config';
import { createPool, isDatabaseReady } from '@relay/persistence';
import { createLogger, createReadiness, runService, startHealthServer } from '@relay/telemetry';

// Claiming and executing tasks arrives in Phase 3. Until then this process only reports its health.
try {
  const config = loadServiceConfig('worker', process.env);
  const logger = createLogger({ service: 'worker', level: config.logLevel });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-worker', logger);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const health = await startHealthServer({ ...config.http, probe: readiness.probe });
      logger.info({ port: health.port }, 'health endpoint listening');
      return {
        stop: async () => {
          readiness.drain();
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
