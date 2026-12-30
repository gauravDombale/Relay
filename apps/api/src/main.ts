import {
  AccessService,
  handlerCatalog,
  LimitService,
  WorkerStatusService,
  RunService,
  RunStreams,
  ScheduleService,
  WorkflowService,
} from '@relay/application';
import { ConfigError, loadApiConfig } from '@relay/config';
import {
  createIdentityStore,
  createPool,
  createTenantStores,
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
import { createOidcSignIn } from './auth/oidc.ts';
import { buildServer } from './server.ts';

try {
  const config = loadApiConfig(process.env);
  const logger = createLogger({ service: 'api', level: config.logLevel, version: config.version });
  await runService({
    logger,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    start: async () => {
      const pool = createPool(config.database, 'relay-api', logger);
      const metrics = new Metrics();
      metrics.observeProcess(config.version);
      const tracing = new Tracing({
        service: 'api',
        ...config.traces,
        version: config.version,
        logger,
        metrics,
      });
      observePool(pool, metrics);
      const readiness = createReadiness({ database: () => isDatabaseReady(pool) });
      // Loaded only on request, because production images do not contain the file.
      const devLogin = config.devLogin ? await import('./auth/dev-login.ts') : undefined;
      const stores = createTenantStores(pool);
      const streams = new RunStreams(stores, (error) => {
        logger.warn({ err: error }, 'event streams ended, because the database did not answer');
      });
      metrics.gauge('relay_api_streams', 'Open event streams', () => streams.size);
      metrics.gauge('relay_api_streams_runs', 'Runs read for streams', () => streams.watched);
      const app = await buildServer({
        logger,
        probe: readiness.probe,
        metrics,
        tracing,
        ingress: config.ingress,
        api: {
          identities: createIdentityStore(pool),
          access: new AccessService(stores),
          workflows: new WorkflowService(stores, handlerCatalog),
          runs: new RunService(stores),
          limits: new LimitService(stores),
          workers: new WorkerStatusService(stores),
          schedules: new ScheduleService(stores),
          streams,
          publicOrigin: config.publicOrigin,
          signIn: config.oidc && createOidcSignIn(config.oidc, config.publicOrigin),
          ...(devLogin && { devLogin: devLogin.registerDevLogin }),
        },
      });
      // On its own port, because the API's port is open to users.
      const operations =
        config.metricsPort === undefined
          ? undefined
          : await startHealthServer({
              host: config.http.host,
              port: config.metricsPort,
              probe: readiness.probe,
              metrics,
            });
      await app.listen({ host: config.http.host, port: config.http.port });
      return {
        stop: async () => {
          readiness.drain();
          await app.close();
          await operations?.close();
          await pool.end();
          await tracing.stop();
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
