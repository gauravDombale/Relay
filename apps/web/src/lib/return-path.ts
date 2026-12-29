const base = 'http://relay.invalid';
const key = 'relay.return-path';

/**
 * A page of a workspace, or undefined. The value comes from an address that anybody can write, so
 * it is read like a browser would, and must not lead to another website.
 */
export function readReturnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/t/') || value.length > 2_000) {
    return undefined;
  }
  const { origin, pathname, search } = new URL(value, base);
  return origin === base && pathname.startsWith('/t/') ? `${pathname}${search}` : undefined;
}

/** Where to sign in, and which page to show afterwards. */
export function signInPath(from: string): string {
  const path = readReturnPath(from);
  return path === undefined ? '/sign-in' : `/sign-in?next=${encodeURIComponent(path)}`;
}

/** Signing in leads over another website and back to the first page, so this tab remembers it. */
export function rememberReturnPath(path: string | undefined): void {
  if (path === undefined) sessionStorage.removeItem(key);
  else sessionStorage.setItem(key, path);
}

export const rememberedReturnPath = (): string | undefined =>
  readReturnPath(sessionStorage.getItem(key));
