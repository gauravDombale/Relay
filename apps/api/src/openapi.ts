import swagger from '@fastify/swagger';
import type { FastifyInstance } from 'fastify';

/** Collects every route registered after this call. See docs/api/openapi.json. */
export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Relay API',
        version: '1.0.0',
        description: 'Errors use RFC 9457 Problem Details with a stable `code`.',
      },
      components: {
        securitySchemes: {
          apiToken: { type: 'http', scheme: 'bearer', description: 'An API token (rly_...)' },
          session: {
            type: 'apiKey',
            in: 'cookie',
            name: '__Host-relay_session',
            description: 'Set by signing in. Changes also need the x-csrf-token header',
          },
        },
      },
      security: [{ apiToken: [] }, { session: [] }],
    },
  });
}
