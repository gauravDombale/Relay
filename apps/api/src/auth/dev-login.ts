import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../problems.ts';
import type { Sessions } from './plugin.ts';

/**
 * Signs in as any name, without a password, for local development and tests.
 * Configuration refuses it in production, and production images do not contain this file.
 */
export function registerDevLogin(app: FastifyInstance, sessions: Sessions): void {
  app.log.warn('development login is enabled: anyone who can reach this port can sign in');
  app.post<{ Body: { name: string } }>(
    '/auth/dev-login',
    {
      schema: {
        hide: true,
        body: {
          type: 'object',
          required: ['name'],
          additionalProperties: false,
          properties: { name: { type: 'string', pattern: '^[a-z0-9-]{1,40}$' } },
        },
      },
    },
    async (request, reply) => {
      if (sessions.isForeignOrigin(request)) {
        return sendProblem(reply, { status: 403, code: 'FORBIDDEN', title: 'Wrong origin' });
      }
      const { name } = request.body;
      await sessions.start(request, reply, {
        issuer: 'urn:relay:development',
        subject: name,
        email: `${name}@example.test`,
        displayName: name,
      });
      return reply.code(204).send();
    },
  );
}
