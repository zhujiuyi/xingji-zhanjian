import { describe, expect, it } from 'vitest';
import type { CorpRoleView } from '@xj/shared/corp/types';
import { newRoleDraft, permName, roleDraftOf, roleDraftProblem, roleEditPayload, roleHolders, togglePerm } from './roleLogic';

const roles: CorpRoleView[] = [{ id: 3, name: '军需官', permissions: ['hangar.view.1', 'hangar.take.1'], preset: 'quartermaster' }];

describe('军团职位编辑', () => {
  it('create payload carries name and ordered permissions', () => {
    const d = { ...newRoleDraft(), name: ' 招募官 ' };
    d.permissions = togglePerm(togglePerm(d.permissions, 'member.kick', true), 'member.recruit', true);
    expect(roleDraftProblem(d, roles)).toBeNull();
    expect(roleEditPayload(d, roles)).toEqual({ kind: 'create', name: '招募官', permissions: ['member.recruit', 'member.kick'] });
  });

  it('update payload only sends changed fields', () => {
    const d = roleDraftOf(roles[0]);
    expect(roleEditPayload(d, roles)).toBeNull();
    d.permissions = togglePerm(d.permissions, 'wallet.view', true);
    expect(roleEditPayload(d, roles)).toEqual({ kind: 'update', roleId: 3, permissions: ['hangar.view.1', 'hangar.take.1', 'wallet.view'] });
    expect(roleEditPayload({ ...roleDraftOf(roles[0]), name: '后勤官' }, roles)).toEqual({ kind: 'update', roleId: 3, name: '后勤官' });
  });

  it('permission names and holder count', () => {
    expect(permName('hangar.take.1')).toBe('仓库取出：公共');
    expect(permName('member.role')).toBe('授予职位');
    expect(roleHolders([{ roleIds: [3] }, { roleIds: [] }], 3)).toBe(1);
  });
});
