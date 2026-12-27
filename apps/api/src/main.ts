import { ConfigError, loadServiceConfig } from '@relay/config';
import { createPool, isDatabaseReady } from '@relay/persistence';
import { createLogger, createReadiness, runService } from '@relay/telemetry';
import { buildServer } from './server.ts';

try {
  const config = loadServiceConfig('api', process.env);
  const logger = createLogger({ service: 'api', level: config.logLevel });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-api', logger);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      const app = buildServer({ logger, probe: readiness.probe });
      await app.listen({ host: config.http.host, port: config.http.port });
      return {
        stop: async () => {
          readiness.drain();
          await app.close();
          await pool.end();
        },
      };
    },
  });
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  createLogger({ service: 'api', level: 'info' }).fatal(
    { problems: error.problems },
    'invalid configuration',
  );
  process.exitCode = 1;
}
