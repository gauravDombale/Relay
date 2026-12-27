import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Metrics } from './metrics.ts';

export type CheckResult = 'ok' | 'failed';
export interface Readiness {
  readonly ready: boolean;
  readonly checks: Readonly<Record<string, CheckResult>>;
}
export type ReadinessProbe = () => Promise<Readiness>;

/** Combines named checks. Failures are reported by name only, never with error details. */
export function createReadiness(checks: Readonly<Record<string, () => Promise<boolean>>>): {
  probe: ReadinessProbe;
  drain: () => void;
} {
  let draining = false;
  return {
    drain: () => {
      draining = true;
    },
    probe: async () => {
      if (draining) return { ready: false, checks: { accepting: 'failed' } };
      const results = await Promise.all(
        Object.entries(checks).map(async ([name, check]): Promise<[string, CheckResult]> => {
          const passed = await check().catch(() => false);
          return [name, passed ? 'ok' : 'failed'];
        }),
      );
      return {
        ready: results.every(([, result]) => result === 'ok'),
        checks: Object.fromEntries(results),
      };
    },
  };
}

export interface HealthServer {
  readonly port: number;
  close(): Promise<void>;
}

/** Health and metrics for operators. It has no authentication, so it must stay private. */
export async function startHealthServer(options: {
  readonly host: string;
  readonly port: number;
  readonly probe: ReadinessProbe;
  readonly metrics?: Metrics;
}): Promise<HealthServer> {
  const server: Server = createServer(
    { requestTimeout: 5_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000 },
    (req, res) => {
      const send = (status: number, body: object): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'GET') {
        send(405, { status: 'method not allowed' });
      } else if (req.url === '/health/live') {
        send(200, { status: 'live' });
      } else if (req.url === '/health/ready') {
        void options.probe().then((result) => {
          send(result.ready ? 200 : 503, {
            status: result.ready ? 'ready' : 'unavailable',
            checks: result.checks,
          });
        });
      } else if (req.url === '/metrics' && options.metrics !== undefined) {
        const { metrics } = options;
        metrics.render().then(
          (text) => {
            res.writeHead(200, {
              'content-type': metrics.contentType,
              'cache-control': 'no-store',
            });
            res.end(text);
          },
          () => {
            send(500, { status: 'unavailable' });
          },
        );
      } else {
        send(404, { status: 'not found' });
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address: AddressInfo | string | null = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : options.port,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
