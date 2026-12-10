/**
 * M4 军团的共享类型：军团、成员、职位与权限、军团钱包分部、军团机库分部、贡献池、招募、解散
 * （《宇宙结构与社交设计》第 8 章；《数据与协议规格》1.4 corp / corp_member / corp_role、2.3“组织”）。
 * 消息负载两端共用，字段只追加不改名。金额、贡献一律整数。
 */
import type { FactionKey } from '../config/types';

/** 军团机库分区 1～6（8.3） */
export type HangarDivision = 1 | 2 | 3 | 4 | 5 | 6;
export const HANGAR_DIVISIONS: readonly HangarDivision[] = [1, 2, 3, 4, 5, 6];
/** 军团钱包分部 1～4（8.4）：主账户、军费、建设、储备 */
export type WalletDivision = 1 | 2 | 3 | 4;
export const WALLET_DIVISIONS: readonly WalletDivision[] = [1, 2, 3, 4];
export const WALLET_DIVISION_DEFAULT_NAME: Record<WalletDivision, string> = { 1: '主账户', 2: '军费', 3: '建设', 4: '储备' };
export const HANGAR_DIVISION_DEFAULT_NAME: Record<HangarDivision, string> = {
  1: '公共',
  2: '弹药补给',
  3: '舰船装备',
  4: '矿物原料',
  5: '生产成品',
  6: '战备储备',
};

/** 权限键（8.2）。封地、军事、建筑、外交的部分键在 M4 只登记，界面灰色显示“后续版本” */
export type CorpPermission =
  | 'member.recruit'
  | 'member.kick'
  | 'member.role'
  | `hangar.view.${HangarDivision}`
  | `hangar.take.${HangarDivision}`
  | 'wallet.view'
  | `wallet.take.${WalletDivision}`
  | 'wallet.tax'
  | 'pool.view'
  | 'pool.spend'
  | 'fief.develop'
  | 'fief.tax'
  | 'fief.defense'
  | 'fleet.command'
  | 'fleet.build'
  | 'structure.manage'
  | 'structure.fuel'
  | 'diplo.standing'
  | 'diplo.war'
  | 'diplo.grant'
  | 'comm.announce'
  | 'comm.calendar'
  | 'comm.mail';

/** 全部权限键（顺序 = 界面顺序） */
export const CORP_PERMISSIONS: readonly CorpPermission[] = [
  'member.recruit',
  'member.kick',
  'member.role',
  ...HANGAR_DIVISIONS.map((n) => `hangar.view.${n}` as const),
  ...HANGAR_DIVISIONS.map((n) => `hangar.take.${n}` as const),
  'wallet.view',
  ...WALLET_DIVISIONS.map((n) => `wallet.take.${n}` as const),
  'wallet.tax',
  'pool.view',
  'pool.spend',
  'fief.develop',
  'fief.tax',
  'fief.defense',
  'fleet.command',
  'fleet.build',
  'structure.manage',
  'structure.fuel',
  'diplo.standing',
  'diplo.war',
  'diplo.grant',
  'comm.announce',
  'comm.calendar',
  'comm.mail',
];

/** 还不能生效的权限，界面显示“后续版本”；fief.*、structure.* 在 M5 开放（M5 工程决定 14）；fleet.build 随 M6 船坞招募开放（任务 8）；diplo.war 随 M6 军团宣战开放（任务 11） */
export const CORP_PERMISSIONS_LATER: readonly CorpPermission[] = [];

/** 招募方向标签（8.6） */
export type CorpTag = 'combat' | 'industry' | 'exploration' | 'trade' | 'nation';

/** 职位（corp_role） */
export interface CorpRoleView {
  id: number;
  name: string;
  permissions: CorpPermission[];
  /** 预设职位的 key（创建军团时自动生成，可修改；自定义职位为 null） */
  preset: string | null;
}

/** 成员（corp_member） */
export interface CorpMemberView {
  charId: number;
  name: string;
  roleIds: number[];
  joinedAt: number;
  isLeader: boolean;
  /** 个人累计转入贡献池的量（贡献榜，8.5） */
  poolContributed: number;
}

/** 军团（corp） */
export interface CorpView {
  id: number;
  name: string;
  ticker: string;
  faction: FactionKey;
  leaderId: number;
  leaderName: string;
  memberCount: number;
  memberMax: number;
  description: string;
  tags: CorpTag[];
  activeHours: string;
  /** 成员税（0～0.5）、贡献税（0～0.2），小数 */
  taxRate: number;
  contributionTaxRate: number;
  autoAccept: boolean;
  recruiting: boolean;
  createdAt: number;
  /** 发起解散后的执行时刻（24 小时冷静期，没有为 null） */
  disbandAt: number | null;
  walletDivisions: { division: WalletDivision; name: string; balance: number | null }[];
  hangarDivisions: { division: HangarDivision; name: string }[];
  /** 有军团仓库（办公室）的空间站 */
  offices: { stationId: number; rentPaidUntil: number }[];
  /** 贡献池余额（没有 pool.view 为 null） */
  pool: number | null;
}

/** 入团申请或邀请（72 小时不处理自动过期） */
export interface CorpApplicationView {
  id: number;
  kind: 'apply' | 'invite';
  corpId: number;
  corpName: string;
  charId: number;
  charName: string;
  message: string;
  createdAt: number;
  expiresAt: number;
}

/** 军团名录的一条（8.6） */
export interface CorpDirectoryEntry {
  id: number;
  name: string;
  ticker: string;
  faction: FactionKey;
  memberCount: number;
  tags: CorpTag[];
  description: string;
  activeHours: string;
}

/** 军团钱包流水（wallet_ledger，钱包键 corp:军团编号:分部） */
export interface CorpWalletLedgerEntry {
  id: number;
  division: WalletDivision;
  amount: number;
  balanceAfter: number;
  code: string;
  refType: string | null;
  refId: number | null;
  /** 经手人（转入、取款、分部转账） */
  actorId: number | null;
  at: number;
}

/** 贡献池流水 */
export interface CorpPoolEntry {
  id: number;
  charId: number | null;
  charName: string | null;
  amount: number;
  source: string;
  at: number;
}

/** CorpQuery：按 kind 查询（一个消息编号覆盖军团窗口的各页签） */
export type CorpQueryPayload =
  | { kind: 'mine' }
  | { kind: 'info'; corpId: number }
  | { kind: 'directory'; faction?: FactionKey; tag?: CorpTag }
  | { kind: 'members' }
  | { kind: 'applications' }
  | { kind: 'wallet'; division: WalletDivision; beforeId?: number }
  | { kind: 'pool'; beforeId?: number }
  | { kind: 'hangarLog'; stationId: number; beforeId?: number }
  | { kind: 'hangar'; stationId: number };

/** CorpQuery { kind: 'mine' } 的回应 */
export interface MyCorpView {
  /** 没有军团（在势力预备役）为 null */
  corp: CorpView | null;
  roles: CorpRoleView[];
  myRoleIds: number[];
  myPermissions: CorpPermission[];
  isLeader: boolean;
  canSucceedLeader?: boolean;
  /** 我收到的邀请、我发出的申请 */
  invites: CorpApplicationView[];
  applications: CorpApplicationView[];
}

/** CorpCreate：在 NPC 空间站停靠时创建（勋士以上、效忠势力、50 万游戏币 S15） */
export interface CorpCreatePayload {
  name: string;
  ticker: string;
  description?: string;
}
/** CorpApply：申请加入（附留言）；withdraw = 撤回 */
export interface CorpApplyPayload {
  corpId: number;
  message?: string;
  withdraw?: boolean;
}
/** CorpRecruit：审批申请 / 发邀请 / 回应邀请 */
export type CorpRecruitPayload =
  | { kind: 'decide'; applicationId: number; accept: boolean }
  | { kind: 'invite'; charName: string }
  | { kind: 'respond'; applicationId: number; accept: boolean };
/** CorpMemberAction：开除、退出、授予 / 撤销职位、转让军团长 */
export type CorpMemberActionPayload =
  | { kind: 'kick'; charId: number }
  | { kind: 'leave' }
  | { kind: 'setRoles'; charId: number; roleIds: number[] }
  | { kind: 'succeedLeader' }
  | { kind: 'transferLeader'; charId: number };
/** CorpRoleEdit：新建 / 修改 / 删除职位（只有军团长） */
export type CorpRoleEditPayload =
  | { kind: 'create'; name: string; permissions: CorpPermission[] }
  | { kind: 'update'; roleId: number; name?: string; permissions?: CorpPermission[] }
  | { kind: 'delete'; roleId: number };
/** CorpWalletTransfer：成员存入、取款、分部之间转账 */
export type CorpWalletTransferPayload =
  | { kind: 'deposit'; division: WalletDivision; amount: number }
  | { kind: 'withdraw'; division: WalletDivision; amount: number }
  | { kind: 'move'; from: WalletDivision; to: WalletDivision; amount: number };
/** CorpPoolTransfer：个人可用贡献转入军团贡献池（只进不出） */
export interface CorpPoolTransferPayload {
  amount: number;
}
/** CorpSettings：改分部名称、税率、招募广告、公告 */
export interface CorpSettingsPayload {
  description?: string;
  tags?: CorpTag[];
  activeHours?: string;
  recruiting?: boolean;
  autoAccept?: boolean;
  taxRate?: number;
  contributionTaxRate?: number;
  walletNames?: Partial<Record<WalletDivision, string>>;
  hangarNames?: Partial<Record<HangarDivision, string>>;
}
/** CorpDisband：发起解散（24 小时冷静期）或撤销 */
/** 军团仓库存取：to = corp 存入第 division 分区；to = hangar 取到个人机库（同一空间站） */
export interface CorpHangarMovePayload {
  itemId: number;
  quantity: number;
  to: 'corp' | 'hangar';
  division?: HangarDivision;
}

/** 军团仓库一个分区的物品 */
export interface CorpHangarItem {
  id: number;
  typeKey: string;
  quantity: number;
  division: HangarDivision;
}

export interface CorpDisbandPayload {
  cancel?: boolean;
}
