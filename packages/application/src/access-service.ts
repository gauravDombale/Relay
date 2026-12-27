import { createHash, randomBytes } from 'node:crypto';
import { ApplicationError, notFound } from './errors.ts';
import { auditEntry, authorized, type Operation, type RequestContext } from './guard.ts';
import type { Role, TokenScope } from './identity.ts';
import type { ApiToken, Member, TenantStore, TenantStores } from './ports.ts';

export const tokenPrefix = 'rly_';
const defaultTokenDays = 90;

export const hashCredential = (value: string): Buffer =>
  createHash('sha256').update(value).digest();

/** 256 random bits, safe to place in a header or cookie. */
export const newCredential = (): string => randomBytes(32).toString('base64url');

const keepsAnOwner = async (store: TenantStore, userId: string): Promise<void> => {
  const owners = await store.lockOwners();
  if (owners.length === 1 && owners[0] === userId) {
    throw new ApplicationError('LAST_OWNER', 'A tenant must keep at least one owner');
  }
};

/** Members and API tokens. */
export class AccessService {
  readonly #stores: TenantStores;

  constructor(stores: TenantStores) {
    this.#stores = stores;
  }

  listMembers(context: RequestContext): Promise<readonly Member[]> {
    return authorized(this.#stores, context, memberOperation('member.list'), (store) =>
      store.listMembers(),
    );
  }

  putMember(context: RequestContext, userId: string, role: Role): Promise<void> {
    const operation = memberOperation('member.put', userId);
    return authorized(this.#stores, context, operation, async (store) => {
      if (role !== 'owner') await keepsAnOwner(store, userId);
      await store.putMember(userId, role);
      await store.audit({ ...auditEntry(context, operation, 'ALLOWED'), details: { role } });
    });
  }

  removeMember(context: RequestContext, userId: string): Promise<void> {
    const operation = memberOperation('member.remove', userId);
    return authorized(this.#stores, context, operation, async (store) => {
      await keepsAnOwner(store, userId);
      if (!(await store.removeMember(userId))) throw notFound('The member');
      await store.audit(auditEntry(context, operation, 'ALLOWED'));
    });
  }

  listTokens(context: RequestContext): Promise<readonly ApiToken[]> {
    return authorized(this.#stores, context, tokenOperation('token.list'), (store) =>
      store.listTokens(),
    );
  }

  /** The returned secret is shown once. Only its hash is stored. */
  createToken(
    context: RequestContext,
    input: { name: string; scopes: readonly TokenScope[]; lifetimeDays?: number | undefined },
  ): Promise<ApiToken & { readonly secret: string }> {
    const operation = tokenOperation('token.create');
    return authorized(this.#stores, context, operation, async (store) => {
      const secret = `${tokenPrefix}${newCredential()}`;
      const token = await store.createToken({
        name: input.name,
        scopes: input.scopes,
        lifetimeDays: input.lifetimeDays ?? defaultTokenDays,
        hash: hashCredential(secret),
        createdBy: context.identity.id,
      });
      await store.audit({
        ...auditEntry(context, operation, 'ALLOWED'),
        resourceId: token.id,
        details: { scopes: [...input.scopes], expiresAt: token.expiresAt },
      });
      return { ...token, secret };
    });
  }

  revokeToken(context: RequestContext, id: string): Promise<void> {
    const operation = tokenOperation('token.revoke', id);
    return authorized(this.#stores, context, operation, async (store) => {
      if (!(await store.revokeToken(id))) throw notFound('The active token');
      await store.audit(auditEntry(context, operation, 'ALLOWED'));
    });
  }
}

const memberOperation = (action: string, resourceId?: string): Operation => ({
  permission: 'member:manage',
  action,
  resourceType: 'member',
  ...(resourceId === undefined ? {} : { resourceId }),
});

const tokenOperation = (action: string, resourceId?: string): Operation => ({
  permission: 'token:manage',
  action,
  resourceType: 'api_token',
  ...(resourceId === undefined ? {} : { resourceId }),
});
