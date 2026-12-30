import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { readPage, readRunFilter, type RunService, type StartedRun } from '@relay/application';
import * as contract from '@relay/contracts';
import { allowNoBody, contextOf, problemResponses } from './shared.ts';

const sendStarted = (
  reply: FastifyReply,
  tenantId: string,
  { replayed, ...run }: StartedRun,
): FastifyReply => {
  // Only here is it certain that the caller belongs to the tenant.
  reply.request.span?.set({ 'relay.tenant_id': tenantId, 'relay.run_id': run.id });
  return reply
    .code(202)
    .header('location', `/api/v1/tenants/${tenantId}/runs/${run.id}`)
    .header('idempotency-replayed', String(replayed))
    .send(run);
};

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
      const run = await runs.start(contextOf(request, params), {
        workflowId: params.workflowId,
        version: body.version,
        input: body.input ?? {},
        idempotencyKey: request.headers['idempotency-key'],
      });
      return sendStarted(reply, params.tenantId, run);
    },
  );

  app.post(
    '/tenants/:tenantId/runs/:runId/rerun',
    {
      schema: {
        tags: ['Runs'],
        summary:
          'Run an ended run again, as a new run with the same version and input. Answers 409 ' +
          'ACKNOWLEDGEMENT_REQUIRED if an effect may have happened and nobody has checked it',
        params: contract.RunParams,
        headers: contract.IdempotencyKey,
        body: contract.Rerun,
        response: { 202: contract.StartedRun, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      const run = await runs.rerun(contextOf(request, params), {
        runId: params.runId,
        mode: body.mode,
        acknowledged: body.acknowledge ?? [],
        idempotencyKey: request.headers['idempotency-key'],
      });
      return sendStarted(reply, params.tenantId, run);
    },
  );

  app.post(
    '/tenants/:tenantId/runs/:runId/cancel',
    {
      schema: {
        tags: ['Runs'],
        summary:
          'Cancel a run. Running tasks are asked to stop, and effects that already happened are ' +
          'not undone. Repeating a cancel changes nothing',
        params: contract.RunParams,
        body: contract.CancelRun,
        response: { 200: contract.ControlledRun, ...problemResponses },
      },
      preValidation: allowNoBody,
    },
    async (request) => {
      const { params, body } = request;
      return runs.cancel(contextOf(request, params), params.runId, body.reason);
    },
  );

  app.post(
    '/tenants/:tenantId/runs/:runId/pause',
    {
      schema: {
        tags: ['Runs'],
        summary:
          'Pause a run. No further task starts. Running tasks may finish, and if they are the ' +
          'last ones, the run ends. Repeating a pause changes nothing',
        params: contract.RunParams,
        body: contract.NoOptions,
        response: { 200: contract.ControlledRun, ...problemResponses },
      },
      preValidation: allowNoBody,
    },
    async (request) => runs.pause(contextOf(request, request.params), request.params.runId),
  );

  app.post(
    '/tenants/:tenantId/runs/:runId/resume',
    {
      schema: {
        tags: ['Runs'],
        summary: 'Resume a paused run. Resuming a run that is not paused changes nothing',
        params: contract.RunParams,
        body: contract.NoOptions,
        response: { 200: contract.ControlledRun, ...problemResponses },
      },
      preValidation: allowNoBody,
    },
    async (request) => runs.resume(contextOf(request, request.params), request.params.runId),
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

  app.get(
    '/tenants/:tenantId/runs',
    {
      schema: {
        tags: ['Runs'],
        summary: 'List or search runs, newest first',
        params: contract.TenantParams,
        querystring: contract.RunQuery,
        response: { 200: contract.RunPage, ...problemResponses },
      },
    },
    async (request) => {
      const { params, query } = request;
      const context = contextOf(request, params);
      const page = await runs.list(context, readPage(query), readRunFilter(query));
      return { ...page, items: [...page.items] };
    },
  );

  app.get(
    '/tenants/:tenantId/runs/:runId/tasks',
    {
      schema: {
        tags: ['Runs'],
        summary: 'List all tasks of a run, without their outputs',
        params: contract.RunParams,
        response: { 200: contract.TaskList, ...problemResponses },
      },
    },
    async (request) => ({
      items: [...(await runs.tasks(contextOf(request, request.params), request.params.runId))],
    }),
  );

  app.get(
    '/tenants/:tenantId/runs/:runId/events',
    {
      schema: {
        tags: ['Runs'],
        summary: 'List what happened in a run, oldest first',
        params: contract.RunParams,
        querystring: contract.EventQuery,
        response: { 200: contract.EventPage, ...problemResponses },
      },
    },
    async (request) => {
      const { after, limit } = request.query;
      const page = await runs.events(contextOf(request, request.params), request.params.runId, {
        ...(after === undefined ? {} : { after }),
        ...(limit === undefined ? {} : { limit: Number(limit) }),
      });
      const items = page.items.map((event) => ({ ...event, payload: { ...event.payload } }));
      return { ...page, items };
    },
  );

  app.get(
    '/tenants/:tenantId/failed-tasks',
    {
      schema: {
        tags: ['Runs'],
        summary:
          'List the tasks of all runs that failed for good, the latest first. Skipped and ' +
          'cancelled tasks are not included. A task stays in the list after a rerun',
        params: contract.TenantParams,
        querystring: contract.PageQuery,
        response: { 200: contract.FailedTaskPage, ...problemResponses },
      },
    },
    async (request) => {
      const page = readPage(request.query);
      const found = await runs.failedTasks(contextOf(request, request.params), page);
      return { ...found, items: [...found.items] };
    },
  );

  app.get(
    '/tenants/:tenantId/tasks/:taskId',
    {
      schema: {
        tags: ['Runs'],
        summary: 'Get a task with its output',
        params: contract.TaskParams,
        response: { 200: contract.Task, ...problemResponses },
      },
    },
    async (request) => {
      const task = await runs.task(contextOf(request, request.params), request.params.taskId);
      return { ...task, output: task.output && { ...task.output } };
    },
  );

  app.get(
    '/tenants/:tenantId/tasks/:taskId/attempts',
    {
      schema: {
        tags: ['Runs'],
        summary: 'List all attempts of a task, oldest first',
        params: contract.TaskParams,
        response: { 200: contract.TaskAttemptList, ...problemResponses },
      },
    },
    async (request) => ({
      items: [...(await runs.attempts(contextOf(request, request.params), request.params.taskId))],
    }),
  );
}
