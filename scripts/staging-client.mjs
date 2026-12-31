// How the scripts and tests reach the staging stack: like a browser, through HTTPS only.
import { access, readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { fileURLToPath } from 'node:url';

export const folder = fileURLToPath(new URL('../infra/staging', import.meta.url));
export const port = Number(process.env.RELAY_STAGING_PORT ?? 8443);
/** Every name below `localhost` is this computer. */
export const address = {
  relay: new URL(`https://relay.localhost:${port}`),
  provider: new URL(`https://id.relay.localhost:${port}`),
};

/** Which of the two places for a release gets the requests. The proxy looks at the same file. */
export const liveColour = () =>
  access(`${folder}/.state/live/green`).then(
    () => 'green',
    () => 'blue',
  );

/**
 * One request that trusts the local authority and nothing else. The name is not looked up, because
 * not every system knows names below `localhost`.
 */
export async function fetchStaging(target, { method = 'GET', headers = {}, body, onText } = {}) {
  const url = new URL(target, address.relay);
  const ca = await readFile(`${folder}/.state/proxy.crt`);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      {
        host: '127.0.0.1',
        port: url.port,
        servername: url.hostname,
        ca,
        method,
        path: `${url.pathname}${url.search}`,
        timeout: 15_000,
        headers: {
          host: url.host,
          ...(body !== undefined && { 'content-length': Buffer.byteLength(body) }),
          ...headers,
        },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          text += chunk;
          onText?.(text, () => response.destroy());
        });
        const answer = () => ({ status: response.statusCode, headers: response.headers, text });
        response.on('close', () => resolve(answer()));
        response.on('error', () => resolve(answer()));
      },
    );
    outgoing.on('timeout', () => outgoing.destroy(new Error(`${url.host} did not answer`)));
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
