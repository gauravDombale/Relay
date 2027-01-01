import { ConfigError, loadMigrateConfig } from '@relay/config';
import { createLogger } from '@relay/telemetry';
import { migrate } from './migrate.ts';

const bootstrapLogger = createLogger({ service: 'migrate', level: 'info' });

try {
  const config = loadMigrateConfig(process.env);
  const logger = createLogger({
    service: 'migrate',
    level: config.logLevel,
    version: config.version,
  });
  const applied = await migrate(config.database, logger);
  logger.info({ applied }, applied.length === 0 ? 'schema is up to date' : 'migrations applied');
} catch (error) {
  if (error instanceof ConfigError) {
    bootstrapLogger.fatal({ problems: error.problems }, 'invalid configuration');
  } else {
    bootstrapLogger.fatal({ err: error }, 'migration failed; no changes were kept');
  }
  process.exitCode = 1;
}
