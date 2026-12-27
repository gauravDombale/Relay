import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { Type } from 'typebox';
import {
  ApplicationError,
  type AccessService,
  type Identity,
  type IdentityStore,
} from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, identityOf, problemResponses } from './shared.ts';

const secured = (tag: string, summary: string) => ({ tags: [tag], summary });

function userOnly(identity: Identity): string {
  if (identity.kind === 'user') return identity.id;
  throw new ApplicationError('FORBIDDEN', 'API tokens cannot create tenants');
}

/** Profile, tenants, members and API tokens. */
export function registerAccessRoutes(
  root: FastifyInstance,
  { access, identities }: { access: AccessService; identities: IdentityStore },
): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  const noContent = { 204: Type.Null(), ...problemResponses };

  app.get(
    '/me',
    {
      schema: {
        ...secured('Access', 'Who am I, and which tenants can I use?'),
        response: { 200: contract.Me, ...problemResponses },
      },
    },
    async (request) => {
      const identity = identityOf(request);
      if (identity.kind === 'token') return { user: null, tenants: [], csrfToken: null };
      const { id, email, displayName } = identity;
      const tenants = await identities.tenantsOf(id);
      return {
        user: { id, email, displayName },
        tenants: [...tenants],
        csrfToken: request.csrfToken,
      };
    },
  );

  app.post(
    '/tenants',
    {
      schema: {
        ...secured('Access', 'Create a tenant that you own'),
        body: contract.CreateTenant,
        response: { 201: contract.CreatedTenant, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { name } = request.body;
      const id = await identities.createTenant(userOnly(identityOf(request)), name, request.id);
      return reply.code(201).send({ id, name });
    },
  );

  app.get(
    '/tenants/:tenantId/members',
    {
      schema: {
        ...secured('Access', 'List members'),
        params: contract.TenantParams,
        response: { 200: contract.MemberList, ...problemResponses },
      },
    },
    async (request) => ({
      items: [...(await access.listMembers(contextOf(request, request.params)))],
    }),
  );

  app.put(
    '/tenants/:tenantId/members/:userId',
    {
      schema: {
        ...secured('Access', 'Add a member or change their role'),
        params: contract.MemberParams,
        body: contract.PutMember,
        response: noContent,
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      await access.putMember(contextOf(request, params), params.userId, body.role);
      return reply.code(204).send(null);
    },
  );

  app.delete(
    '/tenants/:tenantId/members/:userId',
    {
      schema: {
        ...secured('Access', 'Remove a member'),
        params: contract.MemberParams,
        response: noContent,
      },
    },
    async (request, reply) => {
      await access.removeMember(contextOf(request, request.params), request.params.userId);
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/tenants/:tenantId/api-tokens',
    {
      schema: {
        ...secured('Access', 'List API tokens'),
        params: contract.TenantParams,
        response: { 200: contract.ApiTokenList, ...problemResponses },
      },
    },
    async (request) => {
      const tokens = await access.listTokens(contextOf(request, request.params));
      return { items: tokens.map((token) => ({ ...token, scopes: [...token.scopes] })) };
    },
  );

  app.post(
    '/tenants/:tenantId/api-tokens',
    {
      schema: {
        ...secured('Access', 'Create an API token. The secret is shown once'),
        params: contract.TenantParams,
        body: contract.CreateApiToken,
        response: { 201: contract.CreatedApiToken, ...problemResponses },
      },
    },
    async (request, reply) => {
      const token = await access.createToken(contextOf(request, request.params), request.body);
      return reply.code(201).send({ ...token, scopes: [...token.scopes] });
    },
  );

  app.delete(
    '/tenants/:tenantId/api-tokens/:tokenId',
    {
      schema: {
        ...secured('Access', 'Revoke an API token'),
        params: contract.TokenParams,
        response: noContent,
      },
    },
    async (request, reply) => {
      await access.revokeToken(contextOf(request, request.params), request.params.tokenId);
      return reply.code(204).send(null);
    },
  );
}
