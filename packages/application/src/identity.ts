export const roles = ['owner', 'admin', 'editor', 'viewer'] as const;
export type Role = (typeof roles)[number];

/** Permissions that an API token may also hold. */
export const tokenScopes = ['workflow:read', 'workflow:write', 'run:read', 'run:write'] as const;
export type TokenScope = (typeof tokenScopes)[number];

export type Permission =
  | TokenScope
  | 'audit:read'
  | 'schedule:manage'
  /** Vouch that somebody checked an effect which may have happened. */
  | 'effect:acknowledge'
  | 'member:manage'
  | 'token:manage'
  | 'limit:manage';

export type Identity =
  | {
      readonly kind: 'user';
      readonly id: string;
      readonly email: string | null;
      readonly displayName: string | null;
    }
  | {
      readonly kind: 'token';
      readonly id: string;
      readonly tenantId: string;
      readonly scopes: readonly TokenScope[];
    };

const viewer: readonly Permission[] = ['workflow:read', 'run:read'];
const editor: readonly Permission[] = [...viewer, 'workflow:write', 'run:write'];
const admin: readonly Permission[] = [
  ...editor,
  'audit:read',
  'schedule:manage',
  'effect:acknowledge',
];

/** The role table from docs/adr/0005-tenancy-auth-rls.md. */
export const rolePermissions: Readonly<Record<Role, readonly Permission[]>> = {
  viewer,
  editor,
  admin,
  owner: [...admin, 'member:manage', 'token:manage', 'limit:manage'],
};

export const rolesWith = (permission: Permission): readonly Role[] =>
  roles.filter((role) => rolePermissions[role].includes(permission));

export function isRole(value: string): value is Role {
  return roles.some((role) => role === value);
}

export function isTokenScope(value: string): value is TokenScope {
  return tokenScopes.some((scope) => scope === value);
}
