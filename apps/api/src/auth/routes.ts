import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem, type Problem } from '../problems.ts';
import type { SignIn } from './oidc.ts';
import type { Authenticate, Sessions } from './plugin.ts';

/** Where the browser goes after signing in: the console, which shares the API's origin. */
const afterLogin = '/';

/** A person sees the console's sign-in page with a reason. Programs get Problem Details. */
export function sendSignInProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  problem: Problem,
): FastifyReply {
  const wantsPage = request.headers.accept?.includes('text/html') === true;
  return wantsPage
    ? reply.redirect(`/sign-in?problem=${problem.code}`, 303)
    : sendProblem(reply, problem);
}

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
  const describe = (summary: string) => ({ tags: ['Sign-in'], summary });

  app.get('/auth/login', { schema: describe('Start signing in') }, async (request, reply) => {
    try {
      if (signIn === undefined) throw new Error('No identity provider is configured');
      const { url, attempt } = await signIn.begin();
      sessions.rememberAttempt(reply, attempt);
      return await reply.redirect(url.href, 303);
    } catch (error) {
      request.log.error({ err: error }, 'cannot start sign-in');
      return sendSignInProblem(request, reply, {
        status: 503,
        code: 'SIGN_IN_UNAVAILABLE',
        title: 'Signing in is temporarily unavailable',
      });
    }
  });

  app.get('/auth/callback', { schema: describe('Finish signing in') }, async (request, reply) => {
    const attempt = sessions.takeAttempt(request, reply);
    let login;
    try {
      if (signIn === undefined || attempt === undefined) throw new Error('No sign-in in progress');
      login = await signIn.finish(new URL(request.url, options.publicOrigin), attempt);
    } catch (error) {
      request.log.warn({ err: error }, 'sign-in rejected');
      return sendSignInProblem(request, reply, {
        status: 401,
        code: 'SIGN_IN_FAILED',
        title: 'Signing in failed. Start again',
      });
    }
    await sessions.start(request, reply, login);
    return reply.redirect(afterLogin, 303);
  });

  const logout = { schema: describe('End the session'), onRequest: options.authenticate };
  app.post('/auth/logout', logout, async (request, reply) => {
    await sessions.end(request, reply);
    return reply.code(204).send();
  });
}
