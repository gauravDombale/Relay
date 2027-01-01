import { subscribe } from 'node:diagnostics_channel';
import { IncomingMessage, Server } from 'node:http';
import { readSettings, visitorAddress } from './lib/settings.ts';

/** For receiving a request. Answers, such as event streams, may take as long as they need. */
const receiveMs = 10_000;
const { trustedProxies } = readSettings(process.env);

// Next forwards `x-forwarded-for` as the visitor sent it, and offers no address to `proxy.ts`.
// Node calls this for each request before Next sees it. The API limits requests per address, so
// it must get the address that is really connected, and not one that the visitor made up. Only a
// proxy that is named in the settings may report another one.
subscribe('http.server.request.start', (message) => {
  const { request, server } = readMessage(message);
  request.headers['x-forwarded-for'] = visitorAddress(
    request.socket.remoteAddress,
    request.headers['x-forwarded-for'],
    trustedProxies,
  );
  // Next sets neither. Node's defaults are 60 s and 5 minutes.
  server.headersTimeout = receiveMs;
  server.requestTimeout = receiveMs;
});

/** Node calls the message's shape experimental, so a change must be an error and not a gap. */
function readMessage(message: unknown): {
  request: IncomingMessage;
  server: Pick<Server, 'headersTimeout' | 'requestTimeout'>;
} {
  if (typeof message === 'object' && message !== null) {
    const request: unknown = Reflect.get(message, 'request');
    const server: unknown = Reflect.get(message, 'server');
    if (request instanceof IncomingMessage && server instanceof Server) return { request, server };
  }
  throw new Error('Node no longer reports requests in the expected way');
}
