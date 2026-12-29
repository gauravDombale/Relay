import {
  findTimeZone,
  nextTime,
  parseCron,
  type Cron,
  type MisfirePolicy,
  type OverlapPolicy,
  type Problem,
} from '@relay/domain';
import { ApplicationError, notFound } from './errors.ts';
import { auditEntry, authorized, type Operation, type RequestContext } from './guard.ts';
import { toPage, type Page, type PageRequest } from './pagination.ts';
import type {
  Schedule,
  ScheduleFiring,
  ScheduleSummary,
  ScheduleValues,
  TenantStore,
  TenantStores,
} from './ports.ts';
import { checkInput, checkSize } from './run-service.ts';

export interface ScheduleRequest {
  readonly name: string;
  readonly workflowId: string;
  /** Undefined means the latest version now. A newer one does not change the schedule. */
  readonly version?: number | undefined;
  readonly cron: string;
  readonly timeZone: string;
  readonly input: unknown;
  readonly misfire: MisfirePolicy;
  readonly overlap: OverlapPolicy;
}

interface Checked {
  readonly values: ScheduleValues;
  readonly version: number;
}

const invalid = (problems: readonly Problem[]): ApplicationError =>
  new ApplicationError('INVALID_INPUT', 'The schedule is not valid', problems);

const operation = (action: string, id?: string): Operation => ({
  permission: 'schedule:manage',
  action: `schedule.${action}`,
  resourceType: 'schedule',
  ...(id === undefined ? {} : { resourceId: id }),
});
const reading = (action: string, id?: string): Operation => ({
  ...operation(action, id),
  permission: 'run:read',
});

function readTimes(cronText: string, timeZoneText: string) {
  const cron = parseCron(cronText);
  const timeZone = findTimeZone(timeZoneText);
  const problems = cron.ok ? [] : [...cron.problems];
  if (timeZone === undefined) {
    const message = 'must be the name of a time zone, such as Europe/Berlin or UTC';
    problems.push({ code: 'INVALID_VALUE', path: 'timeZone', message });
  }
  if (!cron.ok || timeZone === undefined) throw invalid(problems);
  return { cron: cron.value, timeZone };
}

/** Times count from now by the database's clock, so none in the past is ever caught up. */
async function nextFrom(store: TenantStore, cron: Cron, timeZone: string): Promise<number> {
  const next = nextTime(cron, timeZone, await store.currentTime());
  if (next === undefined) throw new Error('A checked expression has no next time');
  return next;
}

/** Manages schedules. The scheduler fires them. */
export class ScheduleService {
  readonly #stores: TenantStores;

  constructor(stores: TenantStores) {
    this.#stores = stores;
  }

  list(context: RequestContext, page: PageRequest): Promise<Page<ScheduleSummary>> {
    return authorized(this.#stores, context, reading('list'), async (store) =>
      toPage(await store.listSchedules(page), page, ({ createdAt, id }) => ({ at: createdAt, id })),
    );
  }

  get(context: RequestContext, id: string): Promise<Schedule> {
    return authorized(this.#stores, context, reading('read', id), (store) =>
      requireSchedule(store.findSchedule(id)),
    );
  }

  /** What happened at each time, the latest first. */
  firings(context: RequestContext, id: string, page: PageRequest): Promise<Page<ScheduleFiring>> {
    return authorized(this.#stores, context, reading('firings', id), async (store) => {
      await requireSchedule(store.findSchedule(id));
      // Times are unique in one schedule, so the ID is only there to complete the cursor.
      return toPage(await store.listFirings(id, page), page, ({ scheduledAt }) => ({
        at: scheduledAt,
        id,
      }));
    });
  }

  /** The new schedule is enabled at once. */
  create(context: RequestContext, request: ScheduleRequest): Promise<Schedule> {
    const { cron, timeZone } = readTimes(request.cron, request.timeZone);
    const create = operation('create');
    return authorized(this.#stores, context, create, async (store) => {
      const { values, version } = await check(store, request, timeZone);
      if (!(await store.hasRoomForSchedule())) {
        const message = 'This account has as many schedules as it may. Delete one first';
        throw new ApplicationError('QUOTA_EXCEEDED', message);
      }
      const id = await store.createSchedule(values, await nextFrom(store, cron, timeZone));
      await store.audit({
        ...auditEntry(context, operation('create', id), 'ALLOWED'),
        details: describe(values, version),
      });
      return requireSchedule(store.findSchedule(id));
    });
  }

  /** Replaces all values, only if nobody else has done so since `revision` was read. */
  replace(
    context: RequestContext,
    id: string,
    revision: number,
    request: ScheduleRequest,
  ): Promise<Schedule> {
    const { cron, timeZone } = readTimes(request.cron, request.timeZone);
    const update = operation('update', id);
    return authorized(this.#stores, context, update, async (store) => {
      // A firing holds the same lock. It uses either all old values or all new ones.
      const current = await requireSchedule(store.lockSchedule(id));
      if (current.revision !== revision) {
        const message = `The schedule has changed. The current revision is ${current.revision}`;
        throw new ApplicationError('REVISION_MISMATCH', message);
      }
      const { values, version } = await check(store, request, timeZone);
      await store.replaceSchedule(id, values);
      // Otherwise the time stays, because it may be due already and must not be lost.
      const sameTimes = current.cron === values.cron && current.timeZone === values.timeZone;
      if (current.enabled && !sameTimes) {
        await store.setNextFiring(id, await nextFrom(store, cron, timeZone));
      }
      await store.audit({
        ...auditEntry(context, update, 'ALLOWED'),
        details: describe(values, version),
      });
      return requireSchedule(store.findSchedule(id));
    });
  }

  /** Continues with the next time from now. Times that passed while it was disabled are not run. */
  enable(context: RequestContext, id: string): Promise<Schedule> {
    return this.#switch(context, operation('enable', id), id, true, async (store, current) => {
      const { cron, timeZone } = readTimes(current.cron, current.timeZone);
      await store.enableSchedule(id, await nextFrom(store, cron, timeZone));
    });
  }

  /** Stops new runs, also those that wait for a limit. Runs that have started go on. */
  disable(context: RequestContext, id: string): Promise<Schedule> {
    return this.#switch(context, operation('disable', id), id, false, (store) =>
      store.disableSchedule(id),
    );
  }

  /** Also removes the list of its firings. Its runs stay. */
  remove(context: RequestContext, id: string): Promise<void> {
    const remove = operation('delete', id);
    return authorized(this.#stores, context, remove, async (store) => {
      if (!(await store.deleteSchedule(id))) throw notFound('The schedule');
      await store.audit(auditEntry(context, remove, 'ALLOWED'));
    });
  }

  #switch(
    context: RequestContext,
    change: Operation,
    id: string,
    enabled: boolean,
    apply: (store: TenantStore, current: Schedule) => Promise<void>,
  ): Promise<Schedule> {
    return authorized(this.#stores, context, change, async (store) => {
      const current = await requireSchedule(store.lockSchedule(id));
      if (current.enabled === enabled) return current;
      await apply(store, current);
      await store.audit(auditEntry(context, change, 'ALLOWED'));
      return requireSchedule(store.findSchedule(id));
    });
  }
}

async function requireSchedule(search: Promise<Schedule | undefined>): Promise<Schedule> {
  const schedule = await search;
  if (schedule === undefined) throw notFound('The schedule');
  return schedule;
}

/** The input is checked now, against a version that never changes, so every firing can use it. */
async function check(
  store: TenantStore,
  request: ScheduleRequest,
  timeZone: string,
): Promise<Checked> {
  const { workflowId, version: wanted, input, name, misfire, overlap } = request;
  checkSize(input);
  if ((await store.findWorkflow(workflowId)) === undefined) throw notFound('The workflow');
  const version = await (wanted === undefined
    ? store.latestVersion(workflowId)
    : store.findVersion(workflowId, wanted));
  if (version === undefined) {
    if (wanted !== undefined) throw notFound('The workflow version');
    throw new ApplicationError('NOT_PUBLISHED', 'Publish the workflow before scheduling it');
  }
  const cron = request.cron.trim().replace(/[ \t]+/g, ' ');
  return {
    version: version.version,
    values: {
      name,
      versionId: version.id,
      cron,
      timeZone,
      input: checkInput(version, input),
      misfire,
      overlap,
    },
  };
}

/** For the audit log. Not the input, which can be large and private. */
const describe = (
  { name, versionId, cron, timeZone, misfire, overlap }: ScheduleValues,
  version: number,
) => ({ name, versionId, version, cron, timeZone, misfire, overlap });
