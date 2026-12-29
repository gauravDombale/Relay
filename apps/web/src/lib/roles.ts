/**
 * What a role may do, as in ADR 0005. This only hides what would be refused anyway: the API alone
 * decides (ADR 0006).
 */
export const roles = ['viewer', 'editor', 'admin', 'owner'] as const;
export type Role = (typeof roles)[number];

export const roleWords: Readonly<Record<Role, string>> = {
  viewer: 'Can look at workflows, runs and schedules',
  editor: 'Can also change workflows, and start and control runs',
  admin: 'Can also manage schedules, read the audit log and vouch for unclear effects',
  owner: 'Can also manage members, API tokens and limits',
};

const atLeast =
  (least: Role) =>
  (role: string | undefined): boolean => {
    const rank = roles.findIndex((known) => known === role);
    return rank >= roles.indexOf(least);
  };

/** Workflows and runs. */
export const canWrite = atLeast('editor');
/** Schedules, the audit log, and vouching for an effect that may have happened. */
export const canOperate = atLeast('admin');
/** Members, API tokens and limits. */
export const canManage = atLeast('owner');

export const isRole = (value: unknown): value is Role => roles.some((role) => role === value);
