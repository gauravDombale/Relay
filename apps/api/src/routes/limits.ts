import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { Type } from 'typebox';
import type { LimitService } from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, problemResponses } from './shared.ts';

export function registerLimitRoutes(root: FastifyInstance, limits: LimitService): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  const documented = (summary: string) => ({ tags: ['Limits'], summary });
  const noContent = { 204: Type.Null(), ...problemResponses };
  const taskType = '/tenants/:tenantId/limits/task-types/:type';

  app.get(
    '/tenants/:tenantId/limits',
    {
      schema: {
        ...documented('What the tenant may use, and what it uses now'),
        params: contract.TenantParams,
        response: { 200: contract.TenantLimits, ...problemResponses },
      },
    },
    async (request) => {
      const found = await limits.get(contextOf(request, request.params));
      return { ...found, taskTypes: [...found.taskTypes] };
    },
  );

  app.put(
    taskType,
    {
      schema: {
        ...documented('Limit how many tasks of one type run at the same time'),
        params: contract.TaskTypeParams,
        body: contract.PutTaskTypeLimit,
        response: noContent,
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      await limits.putTaskTypeLimit(contextOf(request, params), params.type, body.maxActive);
      return reply.code(204).send(null);
    },
  );

  app.delete(
    taskType,
    {
      schema: {
        ...documented('Remove the limit of one task type'),
        params: contract.TaskTypeParams,
        response: noContent,
      },
    },
    async (request, reply) => {
      const { params } = request;
      await limits.removeTaskTypeLimit(contextOf(request, params), params.type);
      return reply.code(204).send(null);
    },
  );
}
