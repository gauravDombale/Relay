/** What the audit log says, in plain words. An action this version does not know keeps its name. */
const actions: Readonly<Record<string, string>> = {
  'tenant.create': 'Create the workspace',
  'member.list': 'Read the members',
  'member.put': 'Set the role of a member',
  'member.remove': 'Remove a member',
  'token.list': 'Read the API tokens',
  'token.create': 'Create an API token',
  'token.revoke': 'Revoke an API token',
  'workflow.create': 'Create a workflow',
  'workflow.draft.update': 'Change a draft',
  'workflow.validate': 'Check a draft',
  'workflow.publish': 'Publish a workflow',
  'run.start': 'Start a run',
  'run.rerun': 'Run again',
  'run.pause': 'Pause a run',
  'run.resume': 'Resume a run',
  'run.cancel': 'Cancel a run',
  'run.timeout': 'Cancel a run that passed its time limit',
  'run.purge': 'Remove old runs',
  'schedule.create': 'Create a schedule',
  'schedule.update': 'Change a schedule',
  'schedule.enable': 'Enable a schedule',
  'schedule.disable': 'Disable a schedule',
  'schedule.delete': 'Delete a schedule',
  'limit.task_type.put': 'Limit a task type',
  'limit.task_type.remove': 'Remove the limit of a task type',
  'audit.list': 'Read the audit log',
  'audit.purge': 'Remove old entries of the audit log',
  'worker.list': 'Read the state of the workers',
};

export const describeAction = (action: string): string =>
  Object.hasOwn(actions, action) ? (actions[action] ?? action) : action;

interface Actor {
  readonly actorKind: string;
  readonly actorId: string | null;
  readonly actorName: string | null;
}

/** A name can be chosen freely, so a token is always marked as one. */
export function describeActor({ actorKind, actorId, actorName }: Actor): string {
  if (actorKind === 'system') return 'Relay';
  const name = actorName ?? `${actorId ?? 'unknown'}, not a member now`;
  return actorKind === 'token' ? `API token ${actorName ?? actorId ?? 'unknown'}` : name;
}

/** Values as `name: value`. Text stays as it is, and everything else is written as JSON. */
export const describeDetails = (details: Readonly<Record<string, unknown>>): string =>
  Object.entries(details)
    .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');

const resources: Readonly<Record<string, string>> = {
  tenant: 'workspace',
  api_token: 'API token',
  task_type: 'task type',
  task_type_limit: 'task type',
  audit_event: 'audit log',
};

export const describeResource = (type: string): string =>
  Object.hasOwn(resources, type) ? (resources[type] ?? type) : type;

const pages: Readonly<Record<string, string>> = {
  run: 'runs',
  workflow: 'workflows',
  schedule: 'schedules',
};

/** The page that shows a resource, below the workspace's address. */
export function resourcePath(type: string, id: string | null): string | undefined {
  const page = Object.hasOwn(pages, type) ? pages[type] : undefined;
  return page === undefined || id === null ? undefined : `${page}/${id}`;
}
