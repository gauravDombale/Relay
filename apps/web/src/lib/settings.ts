/** What the console's server reads from its environment. It holds no secrets. */
export interface Settings {
  readonly apiOrigin: string;
  /** Shows the form for the development login. The API decides whether that login exists. */
  readonly devLogin: boolean;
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
  return { apiOrigin: url.origin, devLogin: devLogin === 'enabled' };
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
