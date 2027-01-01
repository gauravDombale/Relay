import { randomUUID } from 'node:crypto';
import { TypeBoxValidatorCompiler, type TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import { fastify, LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { Type } from 'typebox';
import type {
  AccessService,
  LimitService,
  WorkerStatusService,
  RunService,
  RunStreams,
  ScheduleService,
  WorkflowService,
} from '@relay/application';
import { Tracing, type Logger, type Metrics, type ReadinessProbe } from '@relay/telemetry';
import { registerAuth, type AuthOptions, type Sessions } from './auth/plugin.ts';
import { registerAuthRoutes } from './auth/routes.ts';
import { registerReadRest } from './read-rest.ts';
import { registerRequestLimits, type Ingress } from './request-limits.ts';
import { registerRequestTraces } from './request-traces.ts';
import { registerOpenApi } from './openapi.ts';
import { registerProblems } from './problems.ts';
import { registerAccessRoutes } from './routes/access.ts';
import { registerLimitRoutes } from './routes/limits.ts';
import { registerWorkerRoutes } from './routes/workers.ts';
import { registerRunRoutes } from './routes/runs.ts';
import { registerScheduleRoutes } from './routes/schedules.ts';
import { registerStreamRoute, streamTimes, type StreamTimes } from './routes/stream.ts';
import { registerWorkflowRoutes } from './routes/workflows.ts';

export interface ApiOptions extends AuthOptions {
  readonly access: AccessService;
  readonly limits: LimitService;
  readonly workers: WorkerStatusService;
  readonly workflows: WorkflowService;
  readonly runs: RunService;
  readonly schedules: ScheduleService;
  readonly streams: RunStreams;
  /** Shortened by tests. */
  readonly streamTimes?: Partial<StreamTimes>;
  /** Adds development-only routes. Never set in production. */
  readonly devLogin?: (app: FastifyInstance, sessions: Sessions) => void;
}

export interface ServerOptions {
  readonly logger: Logger;
  readonly probe: ReadinessProbe;
  readonly metrics?: Metrics;
  readonly tracing?: Tracing;
  readonly ingress: Ingress;
  /** Everything beyond health. Left out only by tests of the server itself. */
  readonly api?: ApiOptions;
  /** Shortened by tests. */
  readonly requestTimeoutMs?: number;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The answer stays open and has no end that the server chooses. */
    readonly stream?: boolean;
  }
}

const acceptableRequestId = /^[A-Za-z0-9_-]{8,64}$/;

const Live = Type.Object({ status: Type.Literal('live') }, { additionalProperties: false });
const Ready = Type.Object(
  {
    status: Type.Union([Type.Literal('ready'), Type.Literal('unavailable')]),
    checks: Type.Record(Type.String(), Type.Union([Type.Literal('ok'), Type.Literal('failed')])),
  },
  { additionalProperties: false },
);

/** Definitions may be 1 MiB; the margin allows for the surrounding JSON. The console knows it too. */
const bodyLimit = 1_200_000;

export async function buildServer(options: ServerOptions): Promise<FastifyInstance> {
  const requestTimeout = options.requestTimeoutMs ?? 10_000;
  const loggerInstance: FastifyBaseLogger = options.logger;
  const app: FastifyInstance = fastify({
    loggerInstance,
    // Replaced below: the default log line includes the full URL, which can carry secrets.
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'requestId',
    }),
    genReqId: (request) => {
      const supplied = request.headers['x-request-id'];
      return typeof supplied === 'string' && acceptableRequestId.test(supplied)
        ? supplied
        : randomUUID();
    },
    bodyLimit,
    // Fastify defaults to no limit, which allows slow-body attacks (GHSA-5jx6-q7gq-p2vm).
    requestTimeout,
    // Node ignores a requestTimeout below headersTimeout (60 s by default), and looks for
    // expired requests only every 30 s. Both must be set or the limit above does nothing.
    http: { headersTimeout: requestTimeout, connectionsCheckingInterval: 1_000 },
    connectionTimeout: 30_000,
    keepAliveTimeout: 65_000,
    routerOptions: { maxParamLength: 100 },
    // Without a trusted proxy, `x-forwarded-for` is only a claim and `request.ip` is the sender.
    trustProxy: options.ingress.trustedProxies.length > 0 && [...options.ingress.trustedProxies],
  });
  app.setValidatorCompiler(TypeBoxValidatorCompiler);

  registerProblems(app);
  registerReadRest(app, bodyLimit);

  const headers = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    // Answers are data. If a browser is made to show one as a page, nothing in it may run.
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'cross-origin-resource-policy': 'same-origin',
    // Browsers apply this to the whole host, so it also covers the console's pages.
    ...(options.api?.publicOrigin.startsWith('https:') && {
      'strict-transport-security': 'max-age=31536000',
    }),
  };
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id).headers(headers);
  });
  registerRequestTraces(app, options.tracing ?? new Tracing({ service: 'api' }));
  const observeRequest = options.metrics?.duration(
    'relay_api_request_seconds',
    'Time to answer a request',
    ['method', 'route', 'status'],
  );
  const countFailure = options.metrics?.counter(
    'relay_api_failures_total',
    'Answers that say that Relay is at fault or overloaded, with a status of 500 or more',
    [],
    [{}],
  );
  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    // Whoever asks for the health every few seconds would drown the users.
    if (reply.statusCode >= 500 && !route.startsWith('/health/')) countFailure?.();
    // A stream stays open for as long as someone watches, which says nothing about speed.
    const timed = request.routeOptions.config.stream !== true;
    // The route's pattern, not its URL, so that no ID and no unlimited set of values gets in.
    if (timed) {
      observeRequest?.(reply.elapsedTime / 1_000, {
        method: request.method,
        route,
        status: String(reply.statusCode),
      });
    }
    // Successful health checks run every few seconds and would drown everything else.
    // Refused floods would too: they are counted, and reported once a minute per address.
    const quiet = route.startsWith('/health/') && reply.statusCode < 400;
    const level = quiet || request.limited ? 'debug' : 'info';
    request.log[level](
      {
        method: request.method,
        route,
        status: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });

  await registerRequestLimits(app, options.ingress, options.metrics);

  const routes = app.withTypeProvider<TypeBoxTypeProvider>();
  routes.get('/health/live', { schema: { response: { 200: Live } } }, () => ({
    status: 'live' as const,
  }));
  routes.get(
    '/health/ready',
    { schema: { response: { 200: Ready, 503: Ready } } },
    async (_, reply) => {
      const { ready, checks } = await options.probe();
      return reply
        .code(ready ? 200 : 503)
        .send({ status: ready ? ('ready' as const) : ('unavailable' as const), checks });
    },
  );

  if (options.api !== undefined) await registerApi(app, options.api);
  return app;
}

async function registerApi(app: FastifyInstance, options: ApiOptions): Promise<void> {
  await registerOpenApi(app);
  const { sessions, authenticate, identify } = await registerAuth(app, options);
  registerAuthRoutes(app, { ...options, sessions, authenticate });
  options.devLogin?.(app, sessions);
  // Authentication is attached to the whole prefix, so a new route cannot forget it.
  await app.register(
    (api, _options, done) => {
      api.addHook('onRequest', authenticate);
      registerAccessRoutes(api, options);
      registerWorkflowRoutes(api, options.workflows);
      registerRunRoutes(api, options.runs);
      const times = { ...streamTimes, ...options.streamTimes };
      registerStreamRoute(api, { ...options, identify, times });
      registerLimitRoutes(api, options.limits);
      registerWorkerRoutes(api, options.workers);
      registerScheduleRoutes(api, options.schedules);
      done();
    },
    { prefix: '/api/v1' },
  );
}
