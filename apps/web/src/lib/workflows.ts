import { answer, api } from '../api/client.ts';
import type { paths } from '../api/schema.d.ts';

/** What the workflow pages read. Each function throws unless the API answered with data. */

type TaskTypes =
  paths['/api/v1/tenants/{tenantId}/task-types']['get']['responses']['200']['content']['application/json'];
export type TaskType = TaskTypes['items'][number];

export interface WorkflowPath {
  readonly tenantId: string;
  readonly workflowId: string;
}

export const listWorkflows = async (
  tenantId: string,
  cursor: string | undefined,
  signal: AbortSignal,
  limit = 25,
) => {
  const query = { limit: String(limit), ...(cursor !== undefined && { cursor }) };
  const params = { path: { tenantId }, query };
  return (await answer(api.GET('/api/v1/tenants/{tenantId}/workflows', { params, signal }))).data;
};

export const getWorkflow = async (path: WorkflowPath, signal: AbortSignal) =>
  (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/workflows/{workflowId}', { params: { path }, signal }),
    )
  ).data;

export const listVersions = async (
  path: WorkflowPath,
  cursor: string | undefined,
  signal: AbortSignal,
  limit = 10,
) => {
  const query = { limit: String(limit), ...(cursor !== undefined && { cursor }) };
  const params = { path, query };
  return (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/workflows/{workflowId}/versions', { params, signal }),
    )
  ).data;
};

export const getVersion = async (path: WorkflowPath, version: number, signal: AbortSignal) => {
  const params = { path: { ...path, version: String(version) } };
  return (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/workflows/{workflowId}/versions/{version}', {
        params,
        signal,
      }),
    )
  ).data;
};

export const getDraft = async (path: WorkflowPath, signal: AbortSignal) =>
  (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/workflows/{workflowId}/draft', {
        params: { path },
        signal,
      }),
    )
  ).data;

export const listTaskTypes = async (tenantId: string, signal: AbortSignal) =>
  (
    await answer(
      api.GET('/api/v1/tenants/{tenantId}/task-types', { params: { path: { tenantId } }, signal }),
    )
  ).data.items;

/** The workflow with one version: the given one, or the latest. */
export async function loadVersion(
  path: WorkflowPath,
  version: number | undefined,
  signal: AbortSignal,
) {
  const workflow = await getWorkflow(path, signal);
  const wanted = version ?? workflow.latestVersion;
  return { workflow, shown: wanted === null ? null : await getVersion(path, wanted, signal) };
}

export const effects: Readonly<Record<string, string>> = {
  PURE: 'No effect outside Relay. Safe to repeat.',
  IDEMPOTENT: 'Has an effect outside Relay. A repeat uses the same key, so it counts once.',
  NON_IDEMPOTENT:
    'Has an effect outside Relay that must not be repeated. If the result is unclear, the task fails for review.',
};
