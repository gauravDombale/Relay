import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import type { RunService } from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, problemResponses } from './shared.ts';

export function registerRunRoutes(root: FastifyInstance, runs: RunService): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();

  app.post(
    '/tenants/:tenantId/workflows/:workflowId/runs',
    {
      schema: {
        tags: ['Runs'],
        summary: 'Start a run. Repeating a request with the same key returns the same run',
        params: contract.WorkflowParams,
        headers: contract.IdempotencyKey,
        body: contract.StartRun,
        response: { 202: contract.StartedRun, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      const { replayed, ...run } = await runs.start(contextOf(request, params), {
        workflowId: params.workflowId,
        version: body.version,
        input: body.input ?? {},
        idempotencyKey: request.headers['idempotency-key'],
      });
      return reply
        .code(202)
        .header('location', `/api/v1/tenants/${params.tenantId}/runs/${run.id}`)
        .header('idempotency-replayed', String(replayed))
        .send(run);
    },
  );

  app.get(
    '/tenants/:tenantId/runs/:runId',
    {
      schema: {
        tags: ['Runs'],
        summary: 'Get a run',
        params: contract.RunParams,
        response: { 200: contract.Run, ...problemResponses },
      },
    },
    async (request) => {
      const run = await runs.get(contextOf(request, request.params), request.params.runId);
      return { ...run, input: { ...run.input } };
    },
  );
}
