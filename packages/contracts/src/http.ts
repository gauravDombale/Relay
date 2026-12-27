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
