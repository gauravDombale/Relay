import { isIP } from 'node:net';

/** What the console's server reads from its environment. It holds no secrets. */
export interface Settings {
  readonly apiOrigin: string;
  /** Shows the form for the development login. The API decides whether that login exists. */
  readonly devLogin: boolean;
  /** The only senders whose `x-forwarded-for` is believed. They must replace what visitors claim. */
  readonly trustedProxies: readonly string[];
}

export function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const value = env['API_ORIGIN'];
  const url = value !== undefined && URL.canParse(value) ? new URL(value) : undefined;
  if (url === undefined || !['http:', 'https:'].includes(url.protocol) || url.origin !== value) {
    throw new Error('API_ORIGIN must be an origin such as http://api:3000');
  }
  const devLogin = env['DEV_LOGIN'] ?? 'disabled';
  if (devLogin !== 'enabled' && devLogin !== 'disabled') {
    throw new Error('DEV_LOGIN must be enabled or disabled');
  }
  const trustedProxies = (env['TRUSTED_PROXIES'] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (!trustedProxies.every((entry) => isIP(entry) !== 0)) {
    throw new Error('TRUSTED_PROXIES must list IP addresses, separated by commas');
  }
  return { apiOrigin: url.origin, devLogin: devLogin === 'enabled', trustedProxies };
}

/**
 * The address that the API should count a request for: the one that is connected, or the one that
 * a trusted proxy reports. A proxy adds its entry last, so only the last one can be believed.
 */
export function visitorAddress(
  connected: string | undefined,
  forwardedFor: string | readonly string[] | undefined,
  trustedProxies: readonly string[],
): string {
  // Node writes IPv4 addresses this way when it listens for both kinds.
  const sender = (connected ?? '').replace(/^::ffff:(?=\d+\.)/, '');
  if (!trustedProxies.includes(sender)) return sender;
  const reported = [forwardedFor ?? []].flat().join(',').split(',').at(-1)?.trim() ?? '';
  return isIP(reported) === 0 ? sender : reported;
}

/** Only scripts and styles that carry this response's nonce may run. */
export function contentSecurityPolicy(nonce: string, development: boolean): string {
  return [
    "default-src 'none'",
    // React needs eval for its error overlay in development only.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}
