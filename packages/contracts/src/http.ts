import { Type, type TSchema } from 'typebox';

const strict = { additionalProperties: false };

export const Uuid = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  description: 'Lowercase UUID',
});
export const Timestamp = Type.String({ description: 'UTC time in ISO 8601 with microseconds' });
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
/** No control characters, and no halves of characters, which PostgreSQL cannot store as JSON. */
const printable = '^[^\\u0000-\\u001f\\ud800-\\udfff]*$';
const Name = Type.String({ minLength: 1, maxLength: 100, pattern: printable });

/** RFC 9457 Problem Details. */
export const ProblemDetails = Type.Object(
  {
    type: Type.String(),
    title: Type.String(),
    status: Type.Integer(),
    code: Type.String({ description: 'Stable and safe to branch on' }),
    requestId: Type.String(),
    detail: Type.Optional(Type.String()),
    problems: Type.Optional(
      Type.Array(
        Type.Object({ code: Type.String(), path: Type.String(), message: Type.String() }, strict),
      ),
    ),
  },
  strict,
);

export const Role = Type.Union([
  Type.Literal('owner'),
  Type.Literal('admin'),
  Type.Literal('editor'),
  Type.Literal('viewer'),
]);
export const TokenScope = Type.Union([
  Type.Literal('workflow:read'),
  Type.Literal('workflow:write'),
  Type.Literal('run:read'),
  Type.Literal('run:write'),
]);

export const TenantParams = Type.Object({ tenantId: Uuid }, strict);

export const Me = Type.Object(
  {
    user: Nullable(
      Type.Object(
        {
          id: Uuid,
          email: Nullable(Type.String()),
          displayName: Nullable(Type.String()),
        },
        strict,
      ),
    ),
    tenants: Type.Array(
      Type.Object({ id: Uuid, name: Type.String(), role: Type.String() }, strict),
    ),
    csrfToken: Nullable(
      Type.String({ description: 'Send as x-csrf-token with every change made using a cookie' }),
    ),
  },
  strict,
);

export const CreateTenant = Type.Object({ name: Name }, strict);
export const CreatedTenant = Type.Object({ id: Uuid, name: Type.String() }, strict);

export const Member = Type.Object(
  {
    userId: Uuid,
    email: Nullable(Type.String()),
    displayName: Nullable(Type.String()),
    role: Type.String(),
    createdAt: Timestamp,
  },
  strict,
);
export const MemberList = Type.Object({ items: Type.Array(Member) }, strict);
export const MemberParams = Type.Object({ tenantId: Uuid, userId: Uuid }, strict);
export const PutMember = Type.Object({ role: Role }, strict);

const Usage = { limit: Type.Integer(), used: Type.Integer() };
export const TenantLimits = Type.Object(
  {
    activeTasks: Type.Object(Usage, strict),
    openRuns: Type.Object(Usage, strict),
    readyTasks: Type.Object(Usage, strict),
    storedBytes: Type.Object(Usage, {
      ...strict,
      description: 'Definitions, inputs and outputs, and an estimate for the history of each task',
    }),
    taskTypes: Type.Array(Type.Object({ type: Type.String(), ...Usage }, strict), {
      description: 'Only the types that have a limit',
    }),
  },
  strict,
);
export const TaskTypeParams = Type.Object(
  { tenantId: Uuid, type: Type.String({ pattern: '^[a-z][a-z0-9_.-]{0,99}$' }) },
  strict,
);
export const PutTaskTypeLimit = Type.Object(
  {
    maxActive: Type.Integer({
      minimum: 1,
      maximum: 10_000,
      description: 'Tasks of this type that may run at the same time, over all runs',
    }),
  },
  strict,
);

const tokenFields = {
  id: Uuid,
  name: Type.String(),
  scopes: Type.Array(Type.String()),
  createdAt: Timestamp,
  expiresAt: Timestamp,
  revokedAt: Nullable(Timestamp),
};
export const ApiToken = Type.Object(tokenFields, strict);
export const ApiTokenList = Type.Object({ items: Type.Array(ApiToken) }, strict);
export const CreatedApiToken = Type.Object(
  { ...tokenFields, secret: Type.String({ description: 'Shown only in this response' }) },
  strict,
);
export const TokenParams = Type.Object({ tenantId: Uuid, tokenId: Uuid }, strict);
export const CreateApiToken = Type.Object(
  {
    name: Name,
    scopes: Type.Array(TokenScope, { minItems: 1, maxItems: 4, uniqueItems: true }),
    lifetimeDays: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 365, description: 'Defaults to 90 days' }),
    ),
  },
  strict,
);

const page = <T extends TSchema>(item: T) =>
  Type.Object({ items: Type.Array(item), nextCursor: Nullable(Type.String()) }, strict);
export const PageQuery = Type.Object(
  {
    limit: Type.Optional(Type.String({ pattern: '^([1-9][0-9]?|100)$', description: '1 to 100' })),
    cursor: Type.Optional(Type.String({ maxLength: 200 })),
  },
  strict,
);

/** Checked in detail by the workflow compiler, which reports a code and location per problem. */
const Definition = Type.Record(Type.String(), Type.Unknown(), {
  description: 'A workflow definition. See docs/low-level-design.md, section 1',
});
export const IfMatch = Type.Object({
  'if-match': Type.Optional(Type.String({ description: 'Required. The ETag that you last read' })),
});

export const WorkflowParams = Type.Object({ tenantId: Uuid, workflowId: Uuid }, strict);
export const Workflow = Type.Object(
  {
    id: Uuid,
    name: Type.String(),
    createdAt: Timestamp,
    latestVersion: Nullable(Type.Integer({ description: 'Null until first published' })),
  },
  strict,
);
export const WorkflowPage = page(Workflow);
export const CreateWorkflow = Type.Object(
  { name: Name, definition: Type.Optional(Definition) },
  strict,
);
export const Draft = Type.Object(
  { revision: Type.Integer(), definition: Definition, updatedAt: Timestamp },
  strict,
);
export const PatchDraft = Type.Object({ definition: Definition }, strict);
export const Validation = Type.Object(
  { revision: Type.Integer(), contentHash: Type.String() },
  strict,
);
export const VersionParams = Type.Object(
  { tenantId: Uuid, workflowId: Uuid, version: Type.String({ pattern: '^[1-9][0-9]{0,8}$' }) },
  strict,
);
export const WorkflowVersion = Type.Object(
  {
    id: Uuid,
    workflowId: Uuid,
    version: Type.Integer(),
    contentHash: Type.String({ description: 'SHA-256 of the RFC 8785 canonical JSON' }),
    publishedAt: Timestamp,
    definition: Definition,
  },
  strict,
);

export const VersionPage = page(
  Type.Object(
    { version: Type.Integer(), contentHash: Type.String(), publishedAt: Timestamp },
    strict,
  ),
);
export const TaskTypeList = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          type: Type.String(),
          version: Type.Integer(),
          effectClass: Type.String({ description: 'PURE, IDEMPOTENT or NON_IDEMPOTENT' }),
          configSchema: Type.Record(Type.String(), Type.Unknown(), {
            description: 'What `config` of such a task may contain. See ADR 0009',
          }),
        },
        strict,
      ),
    ),
  },
  strict,
);

export const AuditEvent = Type.Object(
  {
    id: Uuid,
    at: Timestamp,
    actorKind: Type.String(),
    actorId: Nullable(Uuid),
    actorName: Nullable(
      Type.String({ description: 'Null for someone who is not a member any more' }),
    ),
    action: Type.String(),
    resourceType: Type.String(),
    resourceId: Nullable(Type.String()),
    outcome: Type.String(),
    requestId: Nullable(Type.String()),
    details: Type.Record(Type.String(), Type.Unknown()),
  },
  strict,
);
export const AuditPage = page(AuditEvent);

const RunStatus = Type.String({
  description: 'QUEUED, RUNNING, PAUSED, CANCELLING, SUCCEEDED, FAILED or CANCELLED',
});
export const IdempotencyKey = Type.Object({
  'idempotency-key': Type.String({
    pattern: '^[\\u0021-\\u007e]{1,200}$',
    description: 'Chosen by the client, for example a UUID. Remembered for 24 hours',
  }),
});
export const StartRun = Type.Object(
  {
    version: Type.Optional(
      Type.Integer({ minimum: 1, maximum: 999_999_999, description: 'Defaults to the latest' }),
    ),
    input: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  strict,
);
export const StartedRun = Type.Object(
  {
    id: Uuid,
    workflowId: Uuid,
    version: Type.Integer(),
    status: RunStatus,
    createdAt: Timestamp,
  },
  strict,
);
export const RunParams = Type.Object({ tenantId: Uuid, runId: Uuid }, strict);
export const CancelRun = Type.Object(
  {
    reason: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 200,
        pattern: printable,
        description: 'Shown to everyone who can see the run',
      }),
    ),
  },
  strict,
);
export const Rerun = Type.Object(
  {
    mode: Type.Union([Type.Literal('FULL'), Type.Literal('FROM_FAILED')], {
      description:
        'FROM_FAILED keeps the outputs of tasks that succeeded and runs the others. FULL runs ' +
        'every task again, so effects outside Relay happen again',
    }),
    acknowledge: Type.Optional(
      Type.Array(Type.String({ pattern: '^[a-z][a-z0-9_-]{0,62}$' }), {
        maxItems: 100,
        uniqueItems: true,
        description:
          'Node IDs of tasks that did not succeed but whose effect may have happened. Name them ' +
          'only after checking with the provider. Only admins and owners may do this. Recorded in the audit log',
      }),
    ),
  },
  strict,
);
/** Pausing and resuming take no options. A field here would be a mistake, so it is refused. */
export const NoOptions = Type.Object({}, strict);
export const ControlledRun = Type.Object({ id: Uuid, status: RunStatus }, strict);
const runFields = {
  id: Uuid,
  workflowId: Uuid,
  workflowName: Type.String({ description: 'The current name, also for older runs' }),
  version: Type.Integer(),
  status: RunStatus,
  total: Type.Integer({ description: 'Tasks in the run' }),
  succeeded: Type.Integer(),
  failed: Type.Integer(),
  unfinished: Type.Integer(),
  cancelReason: Nullable(
    Type.String({ description: 'RUN_TIMEOUT if the run passed its deadline' }),
  ),
  createdAt: Timestamp,
  deadlineAt: Type.Unsafe<string>({
    ...Timestamp,
    description: 'UTC time at which Relay cancels the run if it is still open',
  }),
  startedAt: Nullable(Timestamp),
  finishedAt: Nullable(Timestamp),
  rerunOf: Nullable(
    Type.Unsafe<string>({ ...Uuid, description: 'The earlier run that this one repeats' }),
  ),
  rerunMode: Nullable(Type.String({ description: 'FULL or FROM_FAILED' })),
};
export const Run = Type.Object(
  { ...runFields, input: Type.Record(Type.String(), Type.Unknown()) },
  strict,
);
export const RunPage = page(Type.Object(runFields, strict));

const Moment = (description: string) =>
  Type.Optional(
    Type.String({
      pattern: '^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(\\.\\d{1,6})?Z$',
      description: `UTC time in ISO 8601. ${description}`,
    }),
  );
export const RunQuery = Type.Object(
  {
    ...PageQuery.properties,
    status: Type.Optional(
      Type.Union(
        [
          Type.Literal('OPEN'),
          Type.Literal('QUEUED'),
          Type.Literal('RUNNING'),
          Type.Literal('PAUSED'),
          Type.Literal('CANCELLING'),
          Type.Literal('SUCCEEDED'),
          Type.Literal('FAILED'),
          Type.Literal('CANCELLED'),
        ],
        { description: 'OPEN means every run that has not ended' },
      ),
    ),
    workflowId: Type.Optional(Uuid),
    createdFrom: Moment('Runs from this moment on'),
    createdBefore: Moment('Runs before this moment'),
  },
  strict,
);

const HandlerVersion = { type: Type.String(), version: Type.Integer() };
export const WorkerStatus = Type.Object(
  {
    workers: Type.Array(
      Type.Object(
        {
          id: Uuid,
          state: Type.String({
            description:
              'RUNNING, STOPPING, STOPPED, or SILENT if it has not reported for 30 seconds',
          }),
          slots: Type.Integer({ description: 'Tasks that it may run at the same time' }),
          running: Type.Integer({
            description: 'Tasks of this tenant that it runs now. Workers serve all tenants',
          }),
          startedAt: Timestamp,
          lastSeenAt: Timestamp,
          taskTypes: Type.Array(Type.Object(HandlerVersion, strict)),
        },
        strict,
      ),
      { description: 'At most 100, running ones first' },
    ),
    taskTypes: Type.Array(
      Type.Object(
        {
          ...HandlerVersion,
          waiting: Type.Integer({ description: 'Ready tasks that a worker may take now' }),
          running: Type.Integer(),
          waitingSince: Nullable(Timestamp),
          workers: Type.Integer({
            description: 'Running workers that support this type. With 0, its tasks cannot start',
          }),
        },
        strict,
      ),
      { description: 'Only the types that this tenant uses now' },
    ),
  },
  strict,
);

const StoredError = Type.Object(
  { code: Type.String({ description: 'Stable and safe to branch on' }), message: Type.String() },
  strict,
);
const taskFields = {
  id: Uuid,
  runId: Uuid,
  nodeId: Type.String(),
  state: Type.String({
    description: 'BLOCKED, READY, RUNNING, RETRY_WAIT, SUCCEEDED, FAILED, SKIPPED or CANCELLED',
  }),
  handlerType: Type.String(),
  handlerVersion: Type.Integer(),
  effectClass: Type.String({ description: 'PURE, IDEMPOTENT or NON_IDEMPOTENT' }),
  attempts: Type.Integer({ description: 'Attempts started so far' }),
  maxAttempts: Type.Integer(),
  retryAt: Nullable(Type.String({ description: 'When the next attempt is due' })),
  error: Nullable(StoredError),
  finishedAt: Nullable(Timestamp),
  imported: Type.Boolean({
    description: 'True if the output was taken from the earlier run, without an attempt',
  }),
  held: Type.Boolean({
    description: 'Ready, but waiting for a pause to end or for the maxActiveTasks of its run',
  }),
};
export const TaskParams = Type.Object({ tenantId: Uuid, taskId: Uuid }, strict);
export const Task = Type.Object(
  { ...taskFields, output: Nullable(Type.Record(Type.String(), Type.Unknown())) },
  strict,
);
export const TaskList = Type.Object({ items: Type.Array(Type.Object(taskFields, strict)) }, strict);
export const FailedTaskPage = page(
  Type.Object(
    {
      id: Uuid,
      runId: Uuid,
      workflowId: Uuid,
      workflowName: Type.String(),
      version: Type.Integer(),
      nodeId: Type.String(),
      handlerType: Type.String(),
      effectClass: taskFields.effectClass,
      attempts: Type.Integer(),
      maxAttempts: Type.Integer(),
      error: Type.Object(StoredError.properties, {
        ...strict,
        description:
          'REVIEW_REQUIRED means that the effect may have happened. Check it with the provider ' +
          'before running the task again',
      }),
      failedAt: Timestamp,
    },
    strict,
  ),
);
const TaskAttempt = Type.Object(
  {
    attempt: Type.Integer(),
    workerId: Uuid,
    startedAt: Timestamp,
    finishedAt: Nullable(Timestamp),
    outcome: Nullable(
      Type.String({
        description: 'SUCCEEDED, FAILED, CANCELLED, LEASE_EXPIRED or TIMEOUT. Null while running',
      }),
    ),
    error: Nullable(StoredError),
  },
  strict,
);
export const TaskAttemptList = Type.Object({ items: Type.Array(TaskAttempt) }, strict);

export const EventQuery = Type.Object(
  {
    limit: PageQuery.properties.limit,
    after: Type.Optional(
      Type.String({
        // Fits a PostgreSQL bigint.
        pattern: '^(0|[1-9][0-9]{0,17})$',
        description: 'The last event already seen',
      }),
    ),
  },
  strict,
);
export const StreamQuery = Type.Object({ after: EventQuery.properties.after }, strict);
export const LastEventId = Type.Object({ 'last-event-id': EventQuery.properties.after });
export const EventStream = {
  description: 'Each message is one event, as in the list of events',
  // Text for clients. The server hands over something that produces it bit by bit.
  content: { 'text/event-stream': { schema: Type.Unsafe<AsyncIterable<unknown>>(Type.String()) } },
};
const RunEvent = Type.Object(
  {
    seq: Type.String({ description: 'Counts from 1 without gaps in each run' }),
    type: Type.String(),
    payloadVersion: Type.Integer(),
    payload: Type.Record(Type.String(), Type.Unknown()),
    at: Timestamp,
  },
  strict,
);
export const EventPage = Type.Object(
  {
    items: Type.Array(RunEvent),
    nextAfter: Type.String({ description: 'Send as `after` to continue, also when polling' }),
    hasMore: Type.Boolean(),
  },
  strict,
);

const ScheduleInput = Type.Record(Type.String(), Type.Unknown());
const Misfire = Type.Union([Type.Literal('FIRE_ONCE'), Type.Literal('SKIP')], {
  description:
    'What to do about times that passed while no scheduler was running. FIRE_ONCE starts one ' +
    'run, for the latest of them. SKIP starts none. Defaults to FIRE_ONCE',
});
const Overlap = Type.Union([Type.Literal('SKIP'), Type.Literal('ALLOW')], {
  description:
    'What to do when the previous run of the schedule has not ended. SKIP starts no run for ' +
    'this time. ALLOW starts another. Defaults to SKIP',
});
export const ScheduleParams = Type.Object({ tenantId: Uuid, scheduleId: Uuid }, strict);
export const PutSchedule = Type.Object(
  {
    name: Name,
    workflowId: Uuid,
    version: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 999_999_999,
        description: 'Defaults to the latest now. Publishing another does not change the schedule',
      }),
    ),
    cron: Type.String({
      minLength: 9,
      maxLength: 200,
      description:
        'Minute, hour, day of the month, month and day of the week, for example 30 9 * * mon-fri',
    }),
    timeZone: Type.String({
      minLength: 1,
      maxLength: 64,
      description:
        'IANA name, for example Europe/Berlin. A local time that the clocks skip runs at the ' +
        'first moment after it. One that happens twice runs the first time only',
    }),
    input: Type.Optional(ScheduleInput),
    misfire: Type.Optional(Misfire),
    overlap: Type.Optional(Overlap),
  },
  strict,
);
const scheduleFields = {
  id: Uuid,
  name: Type.String(),
  workflowId: Uuid,
  workflowName: Type.String(),
  version: Type.Integer(),
  cron: Type.String(),
  timeZone: Type.String(),
  misfire: Misfire,
  overlap: Overlap,
  enabled: Type.Boolean(),
  nextFireAt: Nullable(Timestamp),
  waiting: Type.Integer({ description: 'Firings that wait because a limit refuses their run' }),
  lastRunId: Nullable(Uuid),
  revision: Type.Integer({ description: 'Changes with every edit. Also sent as the ETag' }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
};
export const Schedule = Type.Object({ ...scheduleFields, input: ScheduleInput }, strict);
export const SchedulePage = page(Type.Object(scheduleFields, strict));
export const FiringPage = page(
  Type.Object(
    {
      scheduledAt: Timestamp,
      status: Type.String({ description: 'PENDING, STARTED or SKIPPED' }),
      reason: Nullable(
        Type.String({ description: 'Why it was skipped: MISSED, OVERLAP, BACKLOG_FULL, DISABLED' }),
      ),
      runId: Nullable(Uuid),
      missedSince: Nullable(
        Type.String({ description: 'The first time that was missed before this one' }),
      ),
      createdAt: Timestamp,
    },
    strict,
  ),
);
