import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type SpanContext,
  type Tracer,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TracerProvider,
  TraceIdRatioBasedSampler,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import type { Logger } from './logger.ts';
import type { Labels, Metrics } from './metrics.ts';

/** IDs, names and codes only. Never inputs, outputs, messages or addresses: traces leave Relay. */
export type SpanAttributes = Readonly<Record<string, string | number | boolean>>;

export interface SpanOptions {
  /** A stored `traceparent`. Without a valid one, the span begins a new trace. */
  readonly parent?: string | null | undefined;
  readonly kind?: 'server' | 'consumer' | 'internal';
  readonly attributes?: SpanAttributes;
  /** Milliseconds since 1970, for something that began earlier. */
  readonly startedAt?: number;
}

/** A piece of work. It is reported only if it is ended. */
export interface Span {
  readonly traceId: string;
  /** The W3C `traceparent` that later work continues from. */
  readonly context: string;
  set(attributes: SpanAttributes): void;
  end(outcome?: { readonly failed: boolean }): void;
}

export interface TracingOptions {
  readonly service: string;
  readonly version?: string;
  /** Where to send spans, as OTLP over HTTP. Without it, IDs are created and nothing is sent. */
  readonly endpoint?: string | undefined;
  /** Of the traces that begin here. The others follow the decision of their first span. */
  readonly samplePercent?: number;
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  /** Shortened by tests. */
  readonly limits?: Partial<TracingLimits>;
}

export interface TracingLimits {
  /** Spans in memory, including those being sent. More are dropped. */
  readonly spans: number;
  readonly sendEveryMs: number;
  /** For one batch with its repetitions. */
  readonly sendTimeoutMs: number;
  /** For the last spans, when the process stops. */
  readonly stopMs: number;
}

const defaultLimits: TracingLimits = {
  spans: 4_096,
  sendEveryMs: 2_000,
  sendTimeoutMs: 5_000,
  stopMs: 1_000,
};
const batch = 512;
const warnEveryMs = 60_000;
const longestText = 256;

const kinds = {
  server: SpanKind.SERVER,
  consumer: SpanKind.CONSUMER,
  internal: SpanKind.INTERNAL,
} as const;

const traceparent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0([01])$/;

function parse(text: string | null | undefined): SpanContext | undefined {
  const [, traceId, spanId, flags] = traceparent.exec(text ?? '') ?? [];
  if (traceId === undefined || spanId === undefined) return undefined;
  // The library itself refuses IDs of only zeros.
  return { traceId, spanId, traceFlags: Number(flags), isRemote: true };
}

type Count = (labels: Labels, by: number) => void;

/** Sends spans in batches, and says what became of each. The library drops them silently. */
function createSender(
  endpoint: string,
  limits: TracingLimits,
  count: Count,
  logger: Logger | undefined,
): SpanProcessor {
  const target = new OTLPTraceExporter({
    url: endpoint,
    timeoutMillis: limits.sendTimeoutMs,
    concurrencyLimit: 2,
  });
  let held = 0;
  let lost = 0;
  let warnedAt = -Infinity;

  const report = (error: unknown): void => {
    if (performance.now() - warnedAt < warnEveryMs) return;
    warnedAt = performance.now();
    // Its response may say anything, so only the kind of failure is logged.
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    const reason = typeof code === 'string' || typeof code === 'number' ? code : 'unknown';
    logger?.warn({ spans: lost, reason }, 'traces are not delivered');
    lost = 0;
  };
  const settle = (spans: number, error: unknown, failed: boolean): void => {
    held -= spans;
    count({ result: failed ? 'failed' : 'sent' }, spans);
    if (!failed) return;
    lost += spans;
    report(error);
  };
  const exporter: SpanExporter = {
    export: (spans, done) => {
      target.export(spans, (result) => {
        const code: number = result.code;
        settle(spans.length, result.error, code !== 0);
        done(result);
      });
    },
    shutdown: () => target.shutdown(),
  };
  const batches = new BatchSpanProcessor({
    exporter,
    maxExportBatchSize: Math.min(batch, limits.spans),
    maxQueueSize: limits.spans,
    scheduledDelayMillis: limits.sendEveryMs,
    // Longer than the exporter's own limit, which ends first and gives the reason.
    exportTimeoutMillis: limits.sendTimeoutMs + 1_000,
  });
  return {
    onStart: () => undefined,
    onEnd: (span: ReadableSpan) => {
      if (held >= limits.spans) {
        lost += 1;
        count({ result: 'dropped' }, 1);
        return;
      }
      held += 1;
      batches.onEnd(span);
    },
    forceFlush: () => batches.forceFlush(),
    shutdown: () => batches.shutdown(),
  };
}

/**
 * Creates the spans of one process. Nothing waits for the collector, and no failure of it reaches
 * the caller. The only place that knows the OpenTelemetry library.
 */
export class Tracing {
  readonly #provider: TracerProvider;
  readonly #tracer: Tracer;
  readonly #stopMs: number;

  constructor(options: TracingOptions) {
    const { service, endpoint, samplePercent = 100, logger, metrics } = options;
    const limits = { ...defaultLimits, ...options.limits };
    this.#stopMs = limits.stopMs;
    const count = metrics?.counter(
      'relay_trace_spans_total',
      'Spans sent to the collector, refused by it, or dropped because too many were waiting',
      ['result'],
      [{ result: 'sent' }, { result: 'failed' }, { result: 'dropped' }],
    );
    this.#provider = new TracerProvider({
      resource: resourceFromAttributes({
        'service.name': `relay-${service}`,
        ...(options.version !== undefined && { 'service.version': options.version }),
      }),
      sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(samplePercent / 100) }),
      spanLimits: { attributeValueLengthLimit: longestText, attributeCountLimit: 32 },
      spanProcessors:
        endpoint === undefined
          ? []
          : [createSender(endpoint, limits, count ?? (() => undefined), logger)],
    });
    this.#tracer = this.#provider.getTracer('relay');
  }

  start(name: string, options: SpanOptions = {}): Span {
    const parent = parse(options.parent);
    const span = this.#tracer.startSpan(
      name,
      {
        kind: kinds[options.kind ?? 'internal'],
        ...(options.attributes && { attributes: { ...options.attributes } }),
        ...(options.startedAt !== undefined && { startTime: options.startedAt }),
      },
      parent === undefined ? ROOT_CONTEXT : trace.setSpanContext(ROOT_CONTEXT, parent),
    );
    const { traceId, spanId, traceFlags } = span.spanContext();
    return {
      traceId,
      context: `00-${traceId}-${spanId}-0${traceFlags & 1}`,
      set: (attributes) => void span.setAttributes({ ...attributes }),
      end: (outcome) => {
        if (outcome?.failed === true) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
      },
    };
  }

  /** Sends what is left, but does not wait long for it. Never throws. */
  async stop(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#stopMs);
    });
    await Promise.race([this.#provider.shutdown().catch(() => undefined), deadline]);
    clearTimeout(timer);
  }
}
