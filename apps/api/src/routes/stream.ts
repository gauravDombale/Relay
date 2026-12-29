import { PassThrough } from 'node:stream';
import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Identity, RunEvent, RunService, RunStreams } from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, problemResponses } from './shared.ts';

export interface StreamTimes {
  /** Below the 30 s after which proxies and this server drop a silent connection. */
  readonly heartbeatMs: number;
  /** How long someone whose access ended may still receive events. */
  readonly recheckMs: number;
  /** A client that takes nothing for this long is disconnected. */
  readonly stalledMs: number;
}

export const streamTimes: StreamTimes = {
  heartbeatMs: 15_000,
  recheckMs: 60_000,
  stalledMs: 30_000,
};

export interface StreamRoute {
  readonly runs: RunService;
  readonly streams: RunStreams;
  /** Reads the session or token again. Undefined if it is no longer valid. */
  readonly identify: (request: FastifyRequest) => Promise<Identity | undefined>;
  readonly times: StreamTimes;
}

/** On each side of the stream. One batch of events may go beyond it. */
const bufferBytes = 16_384;

/** JSON has no line breaks of its own, so one `data` line always holds the whole event. */
const written = (event: RunEvent): string => `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
const signal = (name: string): string => `event: ${name}\ndata: {}\n\n`;

export function registerStreamRoute(root: FastifyInstance, route: StreamRoute): void {
  const { runs, streams, identify, times } = route;
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  // Before the server waits for its open connections, which would otherwise never end.
  root.addHook('preClose', (done) => {
    streams.close();
    done();
  });

  app.get(
    '/tenants/:tenantId/runs/:runId/events/stream',
    {
      config: { stream: true },
      schema: {
        tags: ['Runs'],
        summary: 'Follow the events of a run as server-sent events',
        description:
          'Sends the events after `Last-Event-ID`, or after `after`, and then each new one within ' +
          'about a second. `end` means that the run has finished. `resync` means that events are ' +
          'no longer stored, so read the run again. `heartbeat` only shows that the stream lives.',
        params: contract.RunParams,
        querystring: contract.StreamQuery,
        headers: contract.LastEventId,
        response: { 200: contract.EventStream, ...problemResponses },
      },
    },
    async (request, reply) => {
      const context = contextOf(request, request.params);
      const { tenantId, runId } = request.params;
      // The header is newer: a browser repeats the address it began with.
      const after = request.headers['last-event-id'] ?? request.query.after ?? '0';
      const release = streams.reserve(context.identity);
      const body = new PassThrough({ highWaterMark: bufferBytes });
      body.once('close', release);
      try {
        await runs.assertReadable(context, runId);
      } catch (error) {
        body.destroy();
        throw error;
      }

      let waitingSince: number | undefined;
      const write = (text: string) => {
        if (body.writableEnded || body.destroyed) return;
        if (!body.write(text)) waitingSince ??= performance.now();
      };
      const subscription = streams.watch({ tenantId, runId }, after, {
        ready: () => waitingSince === undefined,
        send: (events) => {
          write(events.map(written).join(''));
        },
        end: (reason) => {
          if (reason === 'FINISHED') write(signal('end'));
          if (reason === 'RESYNC') write(signal('resync'));
          body.end();
        },
      });
      body.on('drain', () => {
        waitingSince = undefined;
        subscription.wake();
      });
      const heartbeat = setInterval(() => {
        if (waitingSince === undefined) write(signal('heartbeat'));
        else if (performance.now() - waitingSince > times.stalledMs) {
          const bufferedBytes = body.writableLength + body.readableLength;
          request.log.warn(
            { bufferedBytes },
            'event stream dropped, because its client takes nothing',
          );
          body.destroy();
        }
      }, times.heartbeatMs);
      const recheck = async () => {
        const identity = await identify(request);
        const { kind, id } = context.identity;
        if (identity?.kind !== kind || identity.id !== id) return false;
        await runs.assertReadable({ ...context, identity }, runId);
        return true;
      };
      const rechecks = setInterval(() => {
        // The client then connects again, and the answer tells it why this one ended.
        recheck().then(
          (allowed) => {
            if (!allowed) body.end();
          },
          () => body.end(),
        );
      }, times.recheckMs);
      body.once('close', () => {
        clearInterval(heartbeat);
        clearInterval(rechecks);
        subscription.stop();
      });
      // The browser may have left during the check. Then nobody would ever read the stream.
      if (request.raw.destroyed || reply.raw.destroyed) body.destroy();
      write('retry: 2000\n\n');
      return reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-store, no-transform') // No compression, which would hold it back.
        .send(body);
    },
  );
}
