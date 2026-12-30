import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';

export interface ReceivedSpan {
  readonly service: string;
  readonly version: unknown;
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | undefined;
  readonly failed: boolean;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly attributes: Readonly<Record<string, unknown>>;
}

interface Attribute {
  readonly key: string;
  readonly value: Readonly<Record<string, unknown>>;
}
interface Body {
  readonly resourceSpans: readonly {
    readonly resource: { readonly attributes: readonly Attribute[] };
    readonly scopeSpans: readonly {
      readonly spans: readonly {
        readonly name: string;
        readonly traceId: string;
        readonly spanId: string;
        readonly parentSpanId?: string;
        readonly startTimeUnixNano: string;
        readonly endTimeUnixNano: string;
        readonly status: { readonly code: number };
        readonly attributes: readonly Attribute[];
      }[];
    }[];
  }[];
}

const read = (attributes: readonly Attribute[]): Record<string, unknown> =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

/** Receives traces as a real collector does, over HTTP. */
export class TestCollector {
  readonly spans: ReceivedSpan[] = [];
  /** Everything that arrived, as text, for proving what did not. */
  raw = '';
  requests = 0;
  /** What it does with a request. Without this, it accepts. */
  answer: ((response: ServerResponse) => void) | undefined;
  url = '';
  readonly #server = createServer((request, response) => {
    this.requests += 1;
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (this.answer !== undefined) {
        this.answer(response);
        return;
      }
      const text = Buffer.concat(chunks).toString();
      this.raw += text;
      this.#keep(JSON.parse(text) as Body);
      response.setHeader('content-type', 'application/json').end('{}');
    });
  });

  static async start(): Promise<TestCollector> {
    const collector = new TestCollector();
    await new Promise<void>((resolve) => collector.#server.listen(0, '127.0.0.1', resolve));
    const address = collector.#server.address();
    assert.ok(typeof address === 'object' && address !== null);
    collector.url = `http://127.0.0.1:${address.port}/v1/traces`;
    return collector;
  }

  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((resolve) => this.#server.close(resolve));
  }

  #keep(body: Body): void {
    for (const { resource, scopeSpans } of body.resourceSpans) {
      const facts = read(resource.attributes);
      const service = String(facts['service.name']);
      for (const span of scopeSpans.flatMap(({ spans }) => spans)) {
        this.spans.push({
          service,
          version: facts['service.version'],
          name: span.name,
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: span.parentSpanId === '' ? undefined : span.parentSpanId,
          failed: span.status.code === 2,
          startedAt: Number(span.startTimeUnixNano) / 1e6,
          endedAt: Number(span.endTimeUnixNano) / 1e6,
          attributes: read(span.attributes),
        });
      }
    }
  }
}
