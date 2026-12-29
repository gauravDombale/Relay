import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import { readPage, type Draft, type WorkflowService } from '@relay/application';
import * as contract from '@relay/contracts';
import { contextOf, etag, expectedRevision, problemResponses } from './shared.ts';

export function registerWorkflowRoutes(root: FastifyInstance, workflows: WorkflowService): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  const base = '/tenants/:tenantId/workflows';
  const documented = (summary: string) => ({ tags: ['Workflows'], summary });
  const draftBody = (draft: Draft) => ({ ...draft, definition: { ...draft.definition } });

  app.get(
    base,
    {
      schema: {
        ...documented('List workflows, newest first'),
        params: contract.TenantParams,
        querystring: contract.PageQuery,
        response: { 200: contract.WorkflowPage, ...problemResponses },
      },
    },
    async (request) => {
      const page = await workflows.list(
        contextOf(request, request.params),
        readPage(request.query),
      );
      return { ...page, items: [...page.items] };
    },
  );

  app.post(
    base,
    {
      schema: {
        ...documented('Create a workflow with its first draft'),
        params: contract.TenantParams,
        body: contract.CreateWorkflow,
        response: { 201: contract.Workflow, ...problemResponses },
      },
    },
    async (request, reply) => {
      const created = await workflows.create(contextOf(request, request.params), request.body);
      return reply.code(201).send(created);
    },
  );

  app.get(
    `${base}/:workflowId`,
    {
      schema: {
        ...documented('Get a workflow'),
        params: contract.WorkflowParams,
        response: { 200: contract.Workflow, ...problemResponses },
      },
    },
    (request) => workflows.get(contextOf(request, request.params), request.params.workflowId),
  );

  app.get(
    `${base}/:workflowId/draft`,
    {
      schema: {
        ...documented('Get the draft. The ETag header identifies its revision'),
        params: contract.WorkflowParams,
        response: { 200: contract.Draft, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params } = request;
      const draft = await workflows.getDraft(contextOf(request, params), params.workflowId);
      return reply.header('etag', etag(draft.revision)).send(draftBody(draft));
    },
  );

  app.patch(
    `${base}/:workflowId/draft`,
    {
      schema: {
        ...documented('Replace the draft definition. Answers 412 if someone else saved first'),
        params: contract.WorkflowParams,
        headers: contract.IfMatch,
        body: contract.PatchDraft,
        response: { 200: contract.Draft, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      const revision = expectedRevision(request.headers['if-match'], reply);
      if (revision === undefined) return reply;
      const draft = await workflows.saveDraft(
        contextOf(request, params),
        params.workflowId,
        revision,
        body.definition,
      );
      return reply.header('etag', etag(draft.revision)).send(draftBody(draft));
    },
  );

  app.post(
    `${base}/:workflowId/validate`,
    {
      schema: {
        ...documented('Check the draft without publishing it'),
        params: contract.WorkflowParams,
        response: { 200: contract.Validation, ...problemResponses },
      },
    },
    (request) => workflows.validate(contextOf(request, request.params), request.params.workflowId),
  );

  app.post(
    `${base}/:workflowId/publish`,
    {
      schema: {
        ...documented('Publish the draft. Answers 200 if the latest version is already the same'),
        params: contract.WorkflowParams,
        headers: contract.IfMatch,
        response: {
          200: contract.WorkflowVersion,
          201: contract.WorkflowVersion,
          ...problemResponses,
        },
      },
    },
    async (request, reply) => {
      const { params } = request;
      const revision = expectedRevision(request.headers['if-match'], reply);
      if (revision === undefined) return reply;
      const { version, created } = await workflows.publish(
        contextOf(request, params),
        params.workflowId,
        revision,
      );
      return reply
        .code(created ? 201 : 200)
        .send({ ...version, definition: { ...version.definition } });
    },
  );

  app.get(
    `${base}/:workflowId/versions`,
    {
      schema: {
        ...documented('List the published versions, newest first'),
        params: contract.WorkflowParams,
        querystring: contract.PageQuery,
        response: { 200: contract.VersionPage, ...problemResponses },
      },
    },
    async (request) => {
      const { params, query } = request;
      const { limit } = readPage({ limit: query.limit });
      const page = await workflows.listVersions(contextOf(request, params), params.workflowId, {
        limit,
        cursor: query.cursor,
      });
      return { ...page, items: [...page.items] };
    },
  );

  app.get(
    '/tenants/:tenantId/task-types',
    {
      schema: {
        ...documented('List the task types that a definition may use'),
        params: contract.TenantParams,
        response: { 200: contract.TaskTypeList, ...problemResponses },
      },
    },
    async (request) => ({
      items: [...(await workflows.listTaskTypes(contextOf(request, request.params)))],
    }),
  );

  app.get(
    `${base}/:workflowId/versions/:version`,
    {
      schema: {
        ...documented('Get a published version. It never changes'),
        params: contract.VersionParams,
        response: { 200: contract.WorkflowVersion, ...problemResponses },
      },
    },
    async (request) => {
      const { params } = request;
      const version = await workflows.getVersion(
        contextOf(request, params),
        params.workflowId,
        Number(params.version),
      );
      return { ...version, definition: { ...version.definition } };
    },
  );

  app.get(
    '/tenants/:tenantId/audit-events',
    {
      schema: {
        tags: ['Audit'],
        summary: 'List audit events, newest first',
        params: contract.TenantParams,
        querystring: contract.PageQuery,
        response: { 200: contract.AuditPage, ...problemResponses },
      },
    },
    async (request) => {
      const page = await workflows.listAudit(
        contextOf(request, request.params),
        readPage(request.query),
      );
      return {
        ...page,
        items: page.items.map((item) => ({ ...item, details: { ...item.details } })),
      };
    },
  );
}
