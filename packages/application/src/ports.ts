import type { JsonObject } from '@relay/domain';
import type { Identity, Role, TokenScope } from './identity.ts';

export interface Session {
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

export interface VerifiedLogin {
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly displayName: string | null;
}

export interface TenantSummary {
  readonly id: string;
  readonly name: string;
  readonly role: string;
}

/** Lookups that happen before a tenant is known. */
export interface IdentityStore {
  login(login: VerifiedLogin, sessionHash: Buffer, sessionSeconds: number): Promise<void>;
  findSession(sessionHash: Buffer): Promise<Session | undefined>;
  revokeSession(sessionHash: Buffer): Promise<void>;
  findToken(
    tokenHash: Buffer,
  ): Promise<{ id: string; tenantId: string; scopes: readonly TokenScope[] } | undefined>;
  tenantsOf(userId: string): Promise<readonly TenantSummary[]>;
  createTenant(userId: string, name: string, requestId: string): Promise<string>;
}

export interface AuditEntry {
  readonly actor: Identity;
  readonly requestId: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly outcome: 'ALLOWED' | 'DENIED';
  readonly details?: JsonObject;
}

export interface Member {
  readonly userId: string;
  readonly email: string | null;
  readonly displayName: string | null;
  readonly role: string;
  readonly createdAt: string;
}

export interface ApiToken {
  readonly id: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

/** Data access inside one transaction, limited to one tenant. */
export interface TenantStore {
  roleOf(userId: string): Promise<Role | undefined>;
  audit(entry: AuditEntry): Promise<void>;

  listMembers(): Promise<readonly Member[]>;
  /** Locks the owners' rows, so two requests cannot both remove "the other" owner. */
  lockOwners(): Promise<readonly string[]>;
  putMember(userId: string, role: Role): Promise<void>;
  removeMember(userId: string): Promise<boolean>;

  listTokens(): Promise<readonly ApiToken[]>;
  createToken(token: {
    name: string;
    hash: Buffer;
    scopes: readonly TokenScope[];
    createdBy: string;
    lifetimeDays: number;
  }): Promise<ApiToken>;
  revokeToken(id: string): Promise<boolean>;
}

export interface TenantStores {
  inTenant<T>(tenantId: string, work: (store: TenantStore) => Promise<T>): Promise<T>;
}
