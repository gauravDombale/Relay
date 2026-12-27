import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../problems.ts';
import type { SignIn } from './oidc.ts';
import type { Authenticate, Sessions } from './plugin.ts';

/** Where the browser goes after signing in. The console replaces this in Phase 5. */
const afterLogin = '/api/v1/me';

export function registerAuthRoutes(
  app: FastifyInstance,
  options: {
    readonly signIn: SignIn | undefined;
    readonly publicOrigin: string;
    readonly sessions: Sessions;
    readonly authenticate: Authenticate;
  },
): void {
  const { signIn, sessions } = options;

  app.get('/auth/login', async (request, reply) => {
    try {
      if (signIn === undefined) throw new Error('No identity provider is configured');
      const { url, attempt } = await signIn.begin();
      sessions.rememberAttempt(reply, attempt);
      return await reply.redirect(url.href, 303);
    } catch (error) {
      request.log.error({ err: error }, 'cannot start sign-in');
      return sendProblem(reply, {
        status: 503,
        code: 'SIGN_IN_UNAVAILABLE',
        title: 'Signing in is temporarily unavailable',
      });
    }
  });

  app.get('/auth/callback', async (request, reply) => {
    const attempt = sessions.takeAttempt(request, reply);
    let login;
    try {
      if (signIn === undefined || attempt === undefined) throw new Error('No sign-in in progress');
      login = await signIn.finish(new URL(request.url, options.publicOrigin), attempt);
    } catch (error) {
      request.log.warn({ err: error }, 'sign-in rejected');
      return sendProblem(reply, {
        status: 401,
        code: 'SIGN_IN_FAILED',
        title: 'Signing in failed. Start again',
      });
    }
    await sessions.start(request, reply, login);
    return reply.redirect(afterLogin, 303);
  });

  app.post('/auth/logout', { onRequest: options.authenticate }, async (request, reply) => {
    await sessions.end(request, reply);
    return reply.code(204).send();
  });
}
