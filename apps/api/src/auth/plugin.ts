import { createHash, timingSafeEqual } from 'node:crypto';
import cookie from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hashCredential,
  newCredential,
  tokenPrefix,
  type Identity,
  type IdentityStore,
  type VerifiedLogin,
} from '@relay/application';
import { sendProblem } from '../problems.ts';
import type { LoginAttempt, SignIn } from './oidc.ts';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by `authenticate`. Null on routes that do not require it. */
    identity: Identity | null;
    csrfToken: string | null;
  }
}

export const sessionSeconds = 8 * 60 * 60;
const loginSeconds = 10 * 60;
const credentialPattern = /^[A-Za-z0-9_-]{43}$/;
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface AuthOptions {
  readonly identities: IdentityStore;
  readonly publicOrigin: string;
  readonly signIn: SignIn | undefined;
}

/** Derived from the session, so it needs no storage and reveals nothing about the session. */
export const csrfTokenFor = (sessionId: string): string =>
  createHash('sha256').update(`relay-csrf\0${sessionId}`).digest('base64url');

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class Sessions {
  readonly #options: AuthOptions;
  readonly #secure: boolean;
  readonly sessionCookie: string;
  readonly loginCookie: string;

  constructor(options: AuthOptions) {
    this.#options = options;
    this.#secure = options.publicOrigin.startsWith('https:');
    // Browsers accept the __Host- prefix only for secure cookies bound to this exact host.
    const prefix = this.#secure ? '__Host-' : '';
    this.sessionCookie = `${prefix}relay_session`;
    this.loginCookie = `${prefix}relay_login`;
  }

  #cookie(maxAge: number) {
    return { path: '/', httpOnly: true, secure: this.#secure, sameSite: 'lax' as const, maxAge };
  }

  sessionId(request: FastifyRequest): string | undefined {
    const value = request.cookies[this.sessionCookie];
    return value !== undefined && credentialPattern.test(value) ? value : undefined;
  }

  /** Always issues a new session ID, and ends any session the browser already had. */
  async start(request: FastifyRequest, reply: FastifyReply, login: VerifiedLogin): Promise<void> {
    const previous = this.sessionId(request);
    const sessionId = newCredential();
    await this.#options.identities.login(login, hashCredential(sessionId), sessionSeconds);
    if (previous !== undefined) {
      await this.#options.identities.revokeSession(hashCredential(previous));
    }
    reply.setCookie(this.sessionCookie, sessionId, this.#cookie(sessionSeconds));
  }

  async end(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const sessionId = this.sessionId(request);
    if (sessionId !== undefined) {
      await this.#options.identities.revokeSession(hashCredential(sessionId));
    }
    reply.clearCookie(this.sessionCookie, this.#cookie(0));
  }

  rememberAttempt(reply: FastifyReply, { state, nonce, verifier }: LoginAttempt): void {
    reply.setCookie(this.loginCookie, `${state}.${nonce}.${verifier}`, this.#cookie(loginSeconds));
  }

  /** Reads the attempt and removes it, so each one can be used once per browser. */
  takeAttempt(request: FastifyRequest, reply: FastifyReply): LoginAttempt | undefined {
    const parts = request.cookies[this.loginCookie]?.split('.') ?? [];
    reply.clearCookie(this.loginCookie, this.#cookie(0));
    const [state, nonce, verifier] = parts;
    if (parts.length !== 3 || !state || !nonce || !verifier) return undefined;
    return parts.every((part) => credentialPattern.test(part))
      ? { state, nonce, verifier }
      : undefined;
  }

  /** True when a browser says the request came from another site. */
  isForeignOrigin(request: FastifyRequest): boolean {
    const { origin } = request.headers;
    return origin !== undefined && origin !== this.#options.publicOrigin;
  }
}

const unauthenticated = (reply: FastifyReply): FastifyReply =>
  sendProblem(reply.header('www-authenticate', 'Bearer'), {
    status: 401,
    code: 'UNAUTHENTICATED',
    title: 'Sign in or provide a valid API token',
  });

export type Authenticate = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<FastifyReply | undefined>;

/** Who sent this request, if the session or token that it carries is still valid. */
export type Identify = (request: FastifyRequest) => Promise<Identity | undefined>;

export async function registerAuth(
  app: FastifyInstance,
  options: AuthOptions,
): Promise<{ sessions: Sessions; authenticate: Authenticate; identify: Identify }> {
  await app.register(cookie);
  app.decorateRequest('identity', null);
  app.decorateRequest('csrfToken', null);
  const { identities } = options;
  const sessions = new Sessions(options);

  const identify: Identify = async (request) => {
    const { authorization } = request.headers;
    if (authorization !== undefined) {
      // A bad token is an error. Falling back to a cookie would hide the mistake.
      const secret = /^Bearer (\S{1,200})$/i.exec(authorization)?.[1];
      const valid =
        secret?.startsWith(tokenPrefix) === true &&
        credentialPattern.test(secret.slice(tokenPrefix.length));
      const token = valid ? await identities.findToken(hashCredential(secret)) : undefined;
      return token && { kind: 'token', ...token };
    }
    const sessionId = sessions.sessionId(request);
    if (sessionId === undefined) return undefined;
    const session = await identities.findSession(hashCredential(sessionId));
    if (session === undefined) return undefined;
    const { userId: id, email, displayName } = session;
    return { kind: 'user', id, email, displayName };
  };

  const authenticate: Authenticate = async (request, reply) => {
    const identity = await identify(request);
    if (identity === undefined) return unauthenticated(reply);
    request.identity = identity;
    const sessionId = sessions.sessionId(request);
    if (identity.kind === 'token' || sessionId === undefined) return undefined;
    const csrfToken = csrfTokenFor(sessionId);
    if (!safeMethods.has(request.method)) {
      // Browsers attach cookies by themselves, so a change must also prove it came from our page.
      const supplied = request.headers['x-csrf-token'];
      const proven = typeof supplied === 'string' && sameText(supplied, csrfToken);
      if (!proven || sessions.isForeignOrigin(request)) {
        return sendProblem(reply, {
          status: 403,
          code: 'CSRF_REJECTED',
          title: 'The x-csrf-token header is missing or wrong',
        });
      }
    }
    request.csrfToken = csrfToken;
    return undefined;
  };
  return { sessions, authenticate, identify };
}
