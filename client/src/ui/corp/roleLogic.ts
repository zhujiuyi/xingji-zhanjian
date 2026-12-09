import {
  CORP_PERMISSIONS,
  HANGAR_DIVISION_DEFAULT_NAME,
  WALLET_DIVISION_DEFAULT_NAME,
  type CorpPermission,
  type CorpRoleEditPayload,
  type CorpRoleView,
  type HangarDivision,
  type WalletDivision,
} from '@xj/shared/corp/types';

/**
 * 军团职位编辑的纯逻辑（M4 任务 19；《宇宙结构与社交设计》8.2 权限表）。
 * 只有军团长能新建、修改、删除职位；职位名 1～16 字（服务器截断到 16 字）。
 */

export const ROLE_NAME_MAX = 16;

const FIXED: Record<string, string> = {
  'member.recruit': '招募成员',
  'member.kick': '开除成员',
  'member.role': '授予职位',
  'wallet.view': '查看钱包',
  'wallet.tax': '设置税率',
  'pool.view': '查看贡献池',
  'pool.spend': '使用贡献池',
  'fief.develop': '封地开发',
  'fief.tax': '封地税收',
  'fief.defense': '封地防务',
  'fleet.command': '指挥军团舰队',
  'fleet.build': '船坞招募',
  'structure.manage': '管理建筑',
  'structure.fuel': '建筑加燃料',
  'diplo.standing': '设置声望',
  'diplo.war': '宣战',
  'diplo.grant': '外交授权',
  'comm.announce': '发布公告',
  'comm.calendar': '编辑日程',
  'comm.mail': '群发邮件',
};

/** 权限的中文名（仓库、钱包分部按默认分部名） */
export function permName(p: CorpPermission): string {
  if (FIXED[p]) return FIXED[p];
  const m = /^(hangar\.view|hangar\.take|wallet\.take)\.(\d)$/.exec(p);
  if (m) {
    const n = Number(m[2]);
    if (m[1] === 'hangar.view') return `仓库查看：${HANGAR_DIVISION_DEFAULT_NAME[n as HangarDivision] ?? n}`;
    if (m[1] === 'hangar.take') return `仓库取出：${HANGAR_DIVISION_DEFAULT_NAME[n as HangarDivision] ?? n}`;
    return `钱包取款：${WALLET_DIVISION_DEFAULT_NAME[n as WalletDivision] ?? n}`;
  }
  return p;
}

/** 权限分组（界面按组排列）：成员、仓库、钱包与贡献池、封地与军事、建筑、外交与通讯 */
export function permGroups(): { title: string; perms: CorpPermission[] }[] {
  const by = (pre: string[]) => CORP_PERMISSIONS.filter((p) => pre.some((x) => p.startsWith(x)));
  return [
    { title: '成员', perms: by(['member.']) },
    { title: '仓库', perms: by(['hangar.']) },
    { title: '钱包与贡献池', perms: by(['wallet.', 'pool.']) },
    { title: '封地与军事', perms: by(['fief.', 'fleet.']) },
    { title: '建筑', perms: by(['structure.']) },
    { title: '外交与通讯', perms: by(['diplo.', 'comm.']) },
  ];
}

/** 职位草稿：新建时 roleId = null */
export interface RoleDraft {
  roleId: number | null;
  name: string;
  permissions: CorpPermission[];
}

export const newRoleDraft = (): RoleDraft => ({ roleId: null, name: '', permissions: [] });
export const roleDraftOf = (r: CorpRoleView): RoleDraft => ({ roleId: r.id, name: r.name, permissions: [...r.permissions] });

/** 勾选 / 取消一项权限（保持 CORP_PERMISSIONS 的顺序） */
export function togglePerm(list: readonly CorpPermission[], p: CorpPermission, on: boolean): CorpPermission[] {
  const set = new Set(list);
  if (on) set.add(p);
  else set.delete(p);
  return CORP_PERMISSIONS.filter((x) => set.has(x));
}

/** 草稿能不能保存（null = 可以） */
export function roleDraftProblem(d: RoleDraft, roles: readonly CorpRoleView[]): string | null {
  const name = d.name.trim();
  if (!name) return '职位名不能为空';
  if ([...name].length > ROLE_NAME_MAX) return `职位名最多 ${ROLE_NAME_MAX} 个字`;
  if (roles.some((r) => r.id !== d.roleId && r.name === name)) return '已有同名职位';
  return null;
}

/** 草稿转成 CorpRoleEdit 负载：新建发全部字段；修改只发变了的字段（没变返回 null） */
export function roleEditPayload(d: RoleDraft, roles: readonly CorpRoleView[]): CorpRoleEditPayload | null {
  const name = d.name.trim();
  if (d.roleId == null) return { kind: 'create', name, permissions: d.permissions };
  const old = roles.find((r) => r.id === d.roleId);
  if (!old) return null;
  const p: CorpRoleEditPayload = { kind: 'update', roleId: d.roleId };
  if (name !== old.name) p.name = name;
  const same = old.permissions.length === d.permissions.length && d.permissions.every((x) => old.permissions.includes(x));
  if (!same) p.permissions = d.permissions;
  return p.name === undefined && p.permissions === undefined ? null : p;
}

/** 有几名成员担任这个职位 */
export const roleHolders = (members: readonly { roleIds: number[] }[], roleId: number): number => members.filter((m) => m.roleIds.includes(roleId)).length;
