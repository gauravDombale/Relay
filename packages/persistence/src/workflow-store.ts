import type {
  AuditRecord,
  Draft,
  VersionSummary,
  Workflow,
  WorkflowStore,
  WorkflowVersion,
} from '@relay/application';
import { isoTime } from './sql.ts';
import type { TransactionClient } from './transaction.ts';

const workflowColumns = `w.id, w.name, ${isoTime('w.created_at')} AS "createdAt",
  (SELECT max(v.version_no) FROM relay.workflow_versions v
   WHERE v.tenant_id = w.tenant_id AND v.workflow_id = w.id) AS "latestVersion"`;
const draftColumns = `revision, definition, ${isoTime('updated_at')} AS "updatedAt"`;
const versionColumns = `id, workflow_id AS "workflowId", version_no AS version,
  encode(content_hash, 'hex') AS "contentHash", ${isoTime('published_at')} AS "publishedAt",
  definition`;

export function createWorkflowStore(client: TransactionClient, tenantId: string): WorkflowStore {
  const findDraft = async (workflowId: string, lock: string): Promise<Draft | undefined> => {
    const result = await client.query<Draft>(
      `SELECT ${draftColumns} FROM relay.workflow_drafts
       WHERE tenant_id = $1 AND workflow_id = $2 ${lock}`,
      [tenantId, workflowId],
    );
    return result.rows[0];
  };

  return {
    listWorkflows: async ({ limit, after }) => {
      const result = await client.query<Workflow>(
        `SELECT ${workflowColumns} FROM relay.workflows w
         WHERE w.tenant_id = $1
           AND ($2::timestamptz IS NULL OR (w.created_at, w.id) < ($2::timestamptz, $3::uuid))
         ORDER BY w.created_at DESC, w.id DESC LIMIT $4`,
        [tenantId, after?.at ?? null, after?.id ?? null, limit + 1],
      );
      return result.rows;
    },
    findWorkflow: async (id) => {
      const result = await client.query<Workflow>(
        `SELECT ${workflowColumns} FROM relay.workflows w WHERE w.tenant_id = $1 AND w.id = $2`,
        [tenantId, id],
      );
      return result.rows[0];
    },
    createWorkflow: async (name, definition) => {
      const result = await client.query<Workflow>(
        `WITH w AS (
           INSERT INTO relay.workflows (tenant_id, name) VALUES ($1, $2) RETURNING *
         ), draft AS (
           INSERT INTO relay.workflow_drafts (tenant_id, workflow_id, definition)
           SELECT tenant_id, id, $3 FROM w
         )
         SELECT ${workflowColumns} FROM w`,
        [tenantId, name, JSON.stringify(definition)],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('the workflow was not returned');
      return row;
    },
    findDraft: (workflowId) => findDraft(workflowId, ''),
    lockDraft: (workflowId) => findDraft(workflowId, 'FOR UPDATE'),
    saveDraft: async (workflowId, revision, definition) => {
      const result = await client.query<Draft>(
        `UPDATE relay.workflow_drafts
         SET definition = $4, revision = revision + 1, updated_at = clock_timestamp()
         WHERE tenant_id = $1 AND workflow_id = $2 AND revision = $3
         RETURNING ${draftColumns}`,
        [tenantId, workflowId, revision, JSON.stringify(definition)],
      );
      return result.rows[0];
    },
    latestVersion: async (workflowId) => {
      const result = await client.query<WorkflowVersion>(
        `SELECT ${versionColumns} FROM relay.workflow_versions
         WHERE tenant_id = $1 AND workflow_id = $2 ORDER BY version_no DESC LIMIT 1`,
        [tenantId, workflowId],
      );
      return result.rows[0];
    },
    findVersion: async (workflowId, version) => {
      const result = await client.query<WorkflowVersion>(
        `SELECT ${versionColumns} FROM relay.workflow_versions
         WHERE tenant_id = $1 AND workflow_id = $2 AND version_no = $3`,
        [tenantId, workflowId, version],
      );
      return result.rows[0];
    },
    listVersions: async (workflowId, before, limit) => {
      const result = await client.query<VersionSummary>(
        `SELECT version_no AS version, encode(content_hash, 'hex') AS "contentHash",
           ${isoTime('published_at')} AS "publishedAt"
         FROM relay.workflow_versions
         WHERE tenant_id = $1 AND workflow_id = $2 AND ($3::integer IS NULL OR version_no < $3)
         ORDER BY version_no DESC LIMIT $4`,
        [tenantId, workflowId, before ?? null, limit],
      );
      return result.rows;
    },
    addVersion: async (workflowId, version, definition, hash) => {
      const result = await client.query<WorkflowVersion>(
        `INSERT INTO relay.workflow_versions
           (tenant_id, workflow_id, version_no, definition, content_hash)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${versionColumns}`,
        [tenantId, workflowId, version, JSON.stringify(definition), hash],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('the version was not returned');
      return row;
    },
    listAudit: async ({ limit, after }) => {
      const result = await client.query<AuditRecord>(
        `SELECT e.id, ${isoTime('e.at')} AS at, e.actor_kind AS "actorKind",
           e.actor_id AS "actorId", coalesce(m.display_name, m.email, t.name) AS "actorName",
           e.action, e.resource_type AS "resourceType", e.resource_id AS "resourceId", e.outcome,
           e.request_id AS "requestId", e.details
         FROM relay.audit_events e
         LEFT JOIN relay.member_profiles() m ON e.actor_kind = 'user' AND m.user_id = e.actor_id
         LEFT JOIN relay.api_tokens t
           ON e.actor_kind = 'token' AND t.tenant_id = e.tenant_id AND t.id = e.actor_id
         WHERE e.tenant_id = $1
           AND ($2::timestamptz IS NULL OR (e.at, e.id) < ($2::timestamptz, $3::uuid))
         ORDER BY e.at DESC, e.id DESC LIMIT $4`,
        [tenantId, after?.at ?? null, after?.id ?? null, limit + 1],
      );
      return result.rows;
    },
  };
}
