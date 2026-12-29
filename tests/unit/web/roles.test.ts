import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { rolePermissions, roles as apiRoles } from '@relay/application';
import { canManage, canOperate, canWrite, isRole, roles } from '@relay/web/roles';

describe('the roles in the console', () => {
  it('agree with the permissions of the API', () => {
    assert.deepEqual(roles.toSorted(), apiRoles.toSorted());
    for (const role of apiRoles) {
      const permissions = rolePermissions[role];
      for (const [shown, needed] of [
        [canWrite, ['workflow:write', 'run:write']],
        [canOperate, ['schedule:manage', 'audit:read', 'effect:acknowledge']],
        [canManage, ['member:manage', 'token:manage', 'limit:manage']],
      ] as const) {
        for (const permission of needed) {
          assert.equal(shown(role), permissions.includes(permission), `${role} ${permission}`);
        }
      }
    }
  });

  it('give nothing to somebody without a role, or with one that is new', () => {
    for (const role of [undefined, '', 'superuser']) {
      assert.deepEqual([canWrite(role), canOperate(role), canManage(role)], [false, false, false]);
      assert.equal(isRole(role), false);
    }
  });
});
