import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import type { TestDatabase } from '@relay/test-support';

export const services = ['api', 'scheduler', 'worker'] as const;
export type Service = (typeof services)[number];

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  await new Promise((resolve) => server.close(resolve));
  return address.port;
}

/** Starts the real, compiled program. */
export const startProcess = (service: Service, env: NodeJS.ProcessEnv) =>
  start(`apps/${service}/dist/main.js`, env);

/** Starts the console's server, as built by `npm run build:web`. */
export const startConsole = (port: number, apiOrigin: string, more: NodeJS.ProcessEnv = {}) =>
  start('apps/web/.next/standalone/apps/web/server.js', {
    PORT: String(port),
    HOSTNAME: '127.0.0.1',
    API_ORIGIN: apiOrigin,
    DEV_LOGIN: 'enabled',
    ...more,
  });

function start(program: string, env: NodeJS.ProcessEnv) {
  const child: ChildProcess = spawn(process.execPath, [program], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return { child, exited, output: () => output };
}
export type RunningProcess = ReturnType<typeof startProcess>;

export function environment(
  database: TestDatabase,
  service: Service,
  port: number,
): NodeJS.ProcessEnv {
  const config = database.config(service);
  return {
    NODE_ENV: 'test',
    HTTP_PORT: String(port),
    DB_HOST: config.host,
    DB_PORT: String(config.port),
    DB_TLS: 'disable',
    DB_PASSWORD: config.password.reveal(),
    ...(service === 'api' && { PUBLIC_ORIGIN: `http://127.0.0.1:${port}` }),
  };
}
