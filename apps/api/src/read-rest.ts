import type { IncomingMessage } from 'node:http';
import type { FastifyInstance } from 'fastify';

/** The console holds back what is above this, so more never comes from there. */
const mostBytes = 1_300_000;

/**
 * An answer that is known early, such as 401, waits until the request has arrived. The console
 * asks for a closed connection after each answer. If the API closed it while the console still
 * sends, the console could lose the answer and report an error 500 instead. Nothing is kept, and
 * the time limit of a request still applies.
 */
export function registerReadRest(app: FastifyInstance, bodyLimit: number): void {
  app.addHook('onSend', async ({ raw }) => {
    const announced = raw.headers['content-length'];
    if (announced === undefined && raw.headers['transfer-encoding'] === undefined) return;
    // The console does not forward these, and whoever announces one may wait for the refusal.
    if (Number(announced ?? 0) > bodyLimit) return;
    await readRest(raw);
  });
}

async function readRest(body: IncomingMessage): Promise<void> {
  if (body.readableEnded || body.destroyed) return;
  await new Promise<void>((resolve) => {
    let bytes = 0;
    const stop = () => {
      body.off('data', count).off('end', stop).off('close', stop).off('error', stop);
      resolve();
    };
    const count = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > mostBytes) stop();
    };
    body.on('data', count).on('end', stop).on('close', stop).on('error', stop);
    body.resume();
  });
}
