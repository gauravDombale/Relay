import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';

export interface TokenChanges {
  /** Replaces claims in the next ID token. Undefined removes a claim. */
  readonly claims?: Readonly<Record<string, unknown>>;
  /** Signs with a key that the provider does not publish. */
  readonly wrongKey?: boolean;
}

export interface TestIdentityProvider {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Every token that it has given out, for proving that none was kept. */
  readonly issued: readonly string[];
  /** Plays the user's part: follows the authorization URL and returns the callback URL. */
  approve(authorizationUrl: URL, subject: string, changes?: TokenChanges): URL;
  stop(): Promise<void>;
}

interface Grant {
  readonly subject: string;
  readonly nonce: string | null;
  readonly challenge: string | null;
  readonly redirectUri: string;
  readonly changes: TokenChanges;
}

/** A small OpenID provider that can also be told to misbehave. For tests only. */
export async function startIdentityProvider(): Promise<TestIdentityProvider> {
  const clientId = 'relay-test';
  const clientSecret = randomBytes(16).toString('hex');
  const published = await generateKeyPair('RS256');
  const unpublished = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(published.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const grants = new Map<string, Grant>();
  const issued: string[] = [];
  let issuer = '';

  const issueToken = async (form: URLSearchParams): Promise<object | undefined> => {
    const code = form.get('code') ?? '';
    const grant = grants.get(code);
    grants.delete(code); // Codes work once.
    const verifier = form.get('code_verifier') ?? '';
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const accepted =
      grant?.challenge === challenge &&
      form.get('redirect_uri') === grant.redirectUri &&
      form.get('client_id') === clientId &&
      form.get('client_secret') === clientSecret;
    if (!accepted) return undefined;
    const now = Math.floor(Date.now() / 1000);
    const claims: JWTPayload = {
      iss: issuer,
      aud: clientId,
      sub: grant.subject,
      iat: now,
      exp: now + 300,
      nonce: grant.nonce,
      email: `${grant.subject}@example.test`,
      email_verified: true,
      name: grant.subject,
      ...grant.changes.claims,
    };
    const { privateKey } = grant.changes.wrongKey === true ? unpublished : published;
    const accessToken = randomBytes(16).toString('hex');
    const idToken = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .sign(privateKey);
    issued.push(accessToken, idToken);
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: idToken,
    };
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const answer = (status: number, body: object): void => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      };
      if (request.url === '/.well-known/openid-configuration') {
        answer(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        });
      } else if (request.url === '/jwks') {
        answer(200, { keys: [jwk] });
      } else if (request.url === '/token') {
        issueToken(new URLSearchParams(Buffer.concat(chunks).toString())).then(
          (token) => {
            answer(token === undefined ? 400 : 200, token ?? { error: 'invalid_grant' });
          },
          () => {
            answer(500, { error: 'server_error' });
          },
        );
      } else {
        answer(404, {});
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port was assigned');
  issuer = `http://127.0.0.1:${address.port}`;

  return {
    issuer,
    clientId,
    clientSecret,
    issued,
    approve: (authorizationUrl, subject, changes = {}) => {
      const query = authorizationUrl.searchParams;
      const code = randomBytes(16).toString('hex');
      const redirectUri = query.get('redirect_uri') ?? '';
      grants.set(code, {
        subject,
        nonce: query.get('nonce'),
        challenge: query.get('code_challenge'),
        redirectUri,
        changes,
      });
      const callback = new URL(redirectUri);
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', query.get('state') ?? '');
      return callback;
    },
    stop: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
