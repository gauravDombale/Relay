import * as client from 'openid-client';
import type { VerifiedLogin } from '@relay/application';
import type { OidcConfig } from '@relay/config';

/** Values that tie the callback to the browser that started signing in. */
export interface LoginAttempt {
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
}

export interface SignIn {
  begin(): Promise<{ url: URL; attempt: LoginAttempt }>;
  /** Rejects unless every check on the response and ID token passes. */
  finish(callback: URL, attempt: LoginAttempt): Promise<VerifiedLogin>;
}

const optionalText = (value: unknown, maxLength: number): string | null =>
  typeof value === 'string' && value !== '' && value.length <= maxLength ? value : null;

export function createOidcSignIn(config: OidcConfig, publicOrigin: string): SignIn {
  const issuer = new URL(config.issuer);
  let discovered: Promise<client.Configuration> | undefined;

  const discover = async (): Promise<client.Configuration> => {
    const insecure = issuer.protocol === 'http:'; // Configuration refuses this in production.
    // The library marks this deprecated only so that it stands out. It is for local providers.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const execute = insecure ? [client.allowInsecureRequests] : [];
    const result = await client.discovery(
      issuer,
      config.clientId,
      undefined,
      client.ClientSecretPost(config.clientSecret.reveal()),
      { timeout: 5, execute },
    );
    // Without this, the library trusts TLS alone and does not check the ID token's signature.
    client.enableNonRepudiationChecks(result);
    return result;
  };
  // Discovered on first use, so the API can start while the provider is down.
  const configuration = (): Promise<client.Configuration> => {
    discovered ??= discover().catch((error: unknown) => {
      discovered = undefined;
      throw error;
    });
    return discovered;
  };

  return {
    begin: async () => {
      const attempt: LoginAttempt = {
        state: client.randomState(),
        nonce: client.randomNonce(),
        verifier: client.randomPKCECodeVerifier(),
      };
      const url = client.buildAuthorizationUrl(await configuration(), {
        redirect_uri: `${publicOrigin}/auth/callback`,
        scope: 'openid email profile',
        state: attempt.state,
        nonce: attempt.nonce,
        code_challenge: await client.calculatePKCECodeChallenge(attempt.verifier),
        code_challenge_method: 'S256',
      });
      return { url, attempt };
    },
    finish: async (callback, attempt) => {
      const tokens = await client.authorizationCodeGrant(await configuration(), callback, {
        expectedState: attempt.state,
        expectedNonce: attempt.nonce,
        pkceCodeVerifier: attempt.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (claims === undefined) throw new Error('The provider returned no ID token');
      return {
        issuer: claims.iss,
        subject: claims.sub,
        // Shown to people only. Access never depends on an email address.
        email: claims['email_verified'] === true ? optionalText(claims['email'], 320) : null,
        displayName: optionalText(claims['name'], 200),
      };
    },
  };
}
