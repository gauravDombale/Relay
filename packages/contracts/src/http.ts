import { Type, type TSchema } from 'typebox';

const strict = { additionalProperties: false };

export const Uuid = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  description: 'Lowercase UUID',
});
export const Timestamp = Type.String({ description: 'UTC time in ISO 8601 with microseconds' });
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Name = Type.String({ minLength: 1, maxLength: 100, pattern: '^[^\\u0000-\\u001f]*$' });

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
  'if-match': Type.Optional(
    Type.String({ description: 'Required. The ETag of the draft that you last read' }),
  ),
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

export const AuditEvent = Type.Object(
  {
    id: Uuid,
    at: Timestamp,
    actorKind: Type.String(),
    actorId: Nullable(Uuid),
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
export const Run = Type.Object(
  {
    id: Uuid,
    workflowId: Uuid,
    version: Type.Integer(),
    status: RunStatus,
    input: Type.Record(Type.String(), Type.Unknown()),
    total: Type.Integer({ description: 'Tasks in the run' }),
    succeeded: Type.Integer(),
    failed: Type.Integer(),
    unfinished: Type.Integer(),
    cancelReason: Nullable(Type.String()),
    createdAt: Timestamp,
    deadlineAt: Timestamp,
    startedAt: Nullable(Timestamp),
    finishedAt: Nullable(Timestamp),
  },
  strict,
);
