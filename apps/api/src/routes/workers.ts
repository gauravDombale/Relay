import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import type { WorkerStatusService } from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, problemResponses } from './shared.ts';

export function registerWorkerRoutes(root: FastifyInstance, status: WorkerStatusService): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  app.get(
    '/tenants/:tenantId/workers',
    {
      schema: {
        tags: ['Workers'],
        summary:
          'List the workers of the last hour, and the task types of this tenant that run or wait',
        params: contract.TenantParams,
        response: { 200: contract.WorkerStatus, ...problemResponses },
      },
    },
    async (request) => {
      const { workers, taskTypes } = await status.get(contextOf(request, request.params));
      return {
        workers: workers.map((worker) => ({ ...worker, taskTypes: [...worker.taskTypes] })),
        taskTypes: [...taskTypes],
      };
    },
  );
}
