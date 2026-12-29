import type { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { FastifyInstance } from 'fastify';
import type { Static } from 'typebox';
import { Type } from 'typebox';
import {
  readPage,
  type Schedule,
  type ScheduleRequest,
  type ScheduleService,
} from '@relay/application';
import * as contract from '@relay/contracts';
import { allowNoBody, contextOf, etag, expectedRevision, problemResponses } from './shared.ts';

const toRequest = (body: Static<typeof contract.PutSchedule>): ScheduleRequest => ({
  ...body,
  input: body.input ?? {},
  misfire: body.misfire ?? 'FIRE_ONCE',
  overlap: body.overlap ?? 'SKIP',
});
const scheduleBody = (schedule: Schedule) => ({ ...schedule, input: { ...schedule.input } });

export function registerScheduleRoutes(root: FastifyInstance, schedules: ScheduleService): void {
  const app = root.withTypeProvider<TypeBoxTypeProvider>();
  const base = '/tenants/:tenantId/schedules';
  const one = `${base}/:scheduleId`;
  const documented = (summary: string) => ({ tags: ['Schedules'], summary });

  app.get(
    base,
    {
      schema: {
        ...documented('List schedules, newest first'),
        params: contract.TenantParams,
        querystring: contract.PageQuery,
        response: { 200: contract.SchedulePage, ...problemResponses },
      },
    },
    async (request) => {
      const page = readPage(request.query);
      const found = await schedules.list(contextOf(request, request.params), page);
      return { ...found, items: [...found.items] };
    },
  );

  app.post(
    base,
    {
      schema: {
        ...documented('Create a schedule. It is enabled at once'),
        params: contract.TenantParams,
        body: contract.PutSchedule,
        response: { 201: contract.Schedule, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      const created = await schedules.create(contextOf(request, params), toRequest(body));
      return reply.code(201).header('etag', etag(created.revision)).send(scheduleBody(created));
    },
  );

  app.get(
    one,
    {
      schema: {
        ...documented('Get a schedule'),
        params: contract.ScheduleParams,
        response: { 200: contract.Schedule, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params } = request;
      const found = await schedules.get(contextOf(request, params), params.scheduleId);
      return reply.header('etag', etag(found.revision)).send(scheduleBody(found));
    },
  );

  app.put(
    one,
    {
      schema: {
        ...documented('Replace a schedule. Answers 412 if someone else changed it first'),
        params: contract.ScheduleParams,
        headers: contract.IfMatch,
        body: contract.PutSchedule,
        response: { 200: contract.Schedule, ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params, body } = request;
      const revision = expectedRevision(request.headers['if-match'], reply);
      if (revision === undefined) return reply;
      const context = contextOf(request, params);
      const saved = await schedules.replace(context, params.scheduleId, revision, toRequest(body));
      return reply.header('etag', etag(saved.revision)).send(scheduleBody(saved));
    },
  );

  app.delete(
    one,
    {
      schema: {
        ...documented('Delete a schedule and the list of its firings. Its runs stay'),
        params: contract.ScheduleParams,
        response: { 204: Type.Null(), ...problemResponses },
      },
    },
    async (request, reply) => {
      const { params } = request;
      await schedules.remove(contextOf(request, params), params.scheduleId);
      return reply.code(204).send(null);
    },
  );

  const switches = {
    enable: 'Enable a schedule. Times that passed meanwhile are not run',
    disable: 'Disable a schedule. Runs that have started go on',
  } as const;
  for (const change of ['enable', 'disable'] as const) {
    app.post(
      `${one}/${change}`,
      {
        schema: {
          ...documented(switches[change]),
          params: contract.ScheduleParams,
          body: contract.NoOptions,
          response: { 200: contract.Schedule, ...problemResponses },
        },
        preValidation: allowNoBody,
      },
      async (request, reply) => {
        const { params } = request;
        const changed = await schedules[change](contextOf(request, params), params.scheduleId);
        return reply.header('etag', etag(changed.revision)).send(scheduleBody(changed));
      },
    );
  }

  app.get(
    `${one}/firings`,
    {
      schema: {
        ...documented('What happened at each time of a schedule, the latest first'),
        params: contract.ScheduleParams,
        querystring: contract.PageQuery,
        response: { 200: contract.FiringPage, ...problemResponses },
      },
    },
    async (request) => {
      const { params, query } = request;
      const context = contextOf(request, params);
      const found = await schedules.firings(context, params.scheduleId, readPage(query));
      return { ...found, items: [...found.items] };
    },
  );
}
