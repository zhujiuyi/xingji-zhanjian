/**
 * M6 外交、战争、和约、招安、军团宣战、征召、势力任务板的共享类型
 * （《势力爵位与领地系统》2.5、4.9、第 8 章；《宇宙结构与社交设计》5.2；《战略 AI 与开服状态》1.6；《成长、探索与 PvE 设计》5.5、5.8；
 * 《数据与协议规格》1.4 diplomacy、1.6 task_board_entry；M6 计划工程决定 12、16、18、20、21）。
 * 消息负载两端共用，字段只追加不改名。游戏币、贡献一律整数；战争分数、厌战度可为小数；时间一律 UTC 毫秒。
 */
import type { PolityKey } from '../nation/types';

// ———————————————— 关系与战争 ————————————————

/**
 * 外交的一方：势力，或宣战用的军团、联盟。
 * diplomacy 表按 (side_a, side_b) 存一对，约定 side_a < side_b（字符串序）。
 */
export type OrganizationWarParty = `corp:${number}` | `alliance:${number}`;
export type WarPartyKey = PolityKey | OrganizationWarParty;
export function corpPartyKey(corpId: number): `corp:${number}` {
  return `corp:${corpId}`;
}
export function corpIdOfParty(key: string | null | undefined): number | null {
  return typeof key === 'string' && /^corp:[1-9]\d*$/.test(key) ? Number(key.slice(5)) : null;
}
export function alliancePartyKey(id: number): `alliance:${number}` {
  return `alliance:${id}`;
}
export function allianceIdOfParty(key: string | null | undefined): number | null {
  return typeof key === 'string' && /^alliance:[1-9]\d*$/.test(key) ? Number(key.slice(9)) : null;
}
/** 一对关系的规范顺序（side_a < side_b） */
export function partyPair(x: WarPartyKey, y: WarPartyKey): [WarPartyKey, WarPartyKey] {
  return x < y ? [x, y] : [y, x];
}

/** 关系：中立、准备（宣战后的准备期）、交战、停战、结盟、附庸（工程决定 12） */
export const DIPLOMACY_STATES = ['neutral', 'preparing', 'war', 'truce', 'alliance', 'vassal'] as const;
export type DiplomacyState = (typeof DIPLOMACY_STATES)[number];
export const DIPLOMACY_STATE_NAME: Record<DiplomacyState, string> = {
  neutral: '中立',
  preparing: '宣战准备',
  war: '交战',
  truce: '停战',
  alliance: '结盟',
  vassal: '附庸',
};

/** 战争种类：玩家势力对 NPC 势力（含带地叛乱、NPC 主动宣战）、玩家势力之间、军团宣战 */
export type WarKind = 'npc' | 'nation' | 'corp';
/** 战争状态：准备期、交战、已结束 */
export type WarStatus = 'preparing' | 'active' | 'ended';
/** 结束方式：和约、招安、一方瓦解或亡国、军团宣战到期、取消（准备期内撤回）、GM */
export type WarEndKind = 'peace' | 'amnesty' | 'collapse' | 'expired' | 'cancelled' | 'gm';

/** 和约条款（8.5、8.7）：割让星球、赔款、停战天数、附庸（每周金额与赎金） */
export type TreatyTerm =
  | { kind: 'cedePlanet'; planetId: number; from: PolityKey; to: PolityKey }
  | { kind: 'reparation'; payer: PolityKey; payee: PolityKey; amount: number }
  | { kind: 'truce'; days: number }
  | { kind: 'vassal'; vassal: PolityKey; suzerain: PolityKey; weekly: number; ransom: number };
/** 协议种类：和约、招安、结盟、附庸 */
export type TreatyKind = 'peace' | 'amnesty' | 'alliance' | 'vassal';
export type TreatyStatus = 'proposed' | 'accepted' | 'rejected' | 'expired' | 'executed' | 'cancelled';

/** 战争事件（war_event.kind；战报和分数明细） */
export type WarEventKind =
  | 'declared'
  | 'started'
  | 'capture'
  | 'planetLost'
  | 'kill'
  | 'punitiveMustered'
  | 'punitiveRepelled'
  | 'weariness'
  | 'peaceProposed'
  | 'peaceRejected'
  | 'amnestyOffered'
  | 'fullWar'
  | 'capitalMoved'
  | 'ended';

/** 一对关系（外交页签） */
export interface DiplomacyRelationView {
  other: WarPartyKey;
  otherName: string;
  state: DiplomacyState;
  since: number;
  /** 准备期、停战期等的截止 */
  until: number | null;
  warId: number | null;
}

/** 一场战争（势力战争页签） */
export interface WarView {
  id: number;
  kind: WarKind;
  a: WarPartyKey;
  b: WarPartyKey;
  aName: string;
  bName: string;
  /** 宣战方 */
  attacker: WarPartyKey;
  status: WarStatus;
  viewerSide?: 'a' | 'b';
  /** 军团战争近一小时有交战记录的星系，供前线图层使用。 */
  combatSystemIds?: number[];
  declaredAt: number;
  startsAt: number;
  endedAt: number | null;
  endKind: WarEndKind | null;
  scoreA: number;
  scoreB: number;
  /** NPC 一方的厌战度 0～100（kind = npc 时有） */
  weariness: number | null;
  /** 讨伐难度系数区间（kind = npc） */
  difficulty: { min: number; max: number } | null;
  /** 已派出 / 被打退的讨伐舰队数 */
  punitive: { sent: number; repelled: number } | null;
  /** 正在集结的讨伐舰队（预警：集结星系、预计到达，8.3） */
  punitiveWarnings: { fleetId: number; musterSystemId: number; targetPlanetId: number; etaAt: number }[];
  /** 全面战争中（8.8） */
  fullWar: boolean;
  /** 我方是否可以提出和谈、当前条款预览 */
  canProposePeace: boolean;
  pendingTreatyId: number | null;
}

export interface WarEventView {
  id: number;
  warId: number;
  kind: WarEventKind;
  side: 'a' | 'b' | null;
  points: number;
  text: string;
  at: number;
}

export interface TreatyView {
  id: number;
  warId: number | null;
  kind: TreatyKind;
  proposer: WarPartyKey;
  receiver: WarPartyKey;
  terms: TreatyTerm[];
  status: TreatyStatus;
  proposedAt: number;
  expiresAt: number | null;
}

// ———————————————— 请求 ————————————————

/** DiplomacyQuery（510）：关系列表（不带参数 = 我所在的玩家势力和军团） */
export interface DiplomacyQueryRequest {
  party?: WarPartyKey;
}
export interface DiplomacyQueryResult {
  self: WarPartyKey | null;
  relations: DiplomacyRelationView[];
  treaties: TreatyView[];
}

/** DiplomacyAction（511，沿用规格名）：宣战、和谈、结盟、附庸（领袖或外交职务提出，领袖确认） */
export type DiplomacyActionRequest =
  | { action: 'declareWar'; target: PolityKey }
  | { action: 'cancelWar'; warId: number }
  | { action: 'proposePeace'; warId: number; terms: TreatyTerm[] }
  | { action: 'respondTreaty'; treatyId: number; accept: boolean }
  | { action: 'proposeAlliance'; target: PolityKey }
  | { action: 'breakAlliance'; target: PolityKey }
  | { action: 'proposeVassal'; target: PolityKey; weekly: number; ransom: number }
  | { action: 'releaseVassal' };

/** WarQuery（512）：战争列表或一场战争的详情（事件分页） */
export interface WarQueryRequest {
  warId?: number;
  page?: number;
}
export interface WarQueryResult {
  wars: WarView[];
  events?: WarEventView[];
}

/** AmnestyRespond（513）：领袖接受 / 拒绝 NPC 的招安（8.5 细则） */
export interface AmnestyRespondRequest {
  treatyId: number;
  accept: boolean;
}

/** CorpWarAction（514）：军团宣战（50 万 S15，24 小时准备，持续 7 天可续；`diplo.war` 权限） */
export interface OrganizationPeaceOffer {
  id: number;
  warId: number;
  proposer: OrganizationWarParty;
  receiver: OrganizationWarParty;
  amount: number;
  surrender: boolean;
}
export type OrganizationPeaceAction =
  | { action: 'listPeace' }
  | { action: 'offerPeace'; warId: number; amount: number; surrender: boolean }
  | { action: 'respondPeace'; treatyId: number; accept: boolean };
export type CorpWarActionRequest = { action: 'declare'; targetCorpId: number } | { action: 'renew'; warId: number } | { action: 'cancel'; warId: number } | OrganizationPeaceAction;

// ———————————————— 征召（4.9，工程决定 21） ————————————————

export type ConscriptionReason = 'borderCampaign' | 'punitive' | 'recover' | 'nationLevy';
export type ConscriptionStatus = 'issued' | 'mustering' | 'attended' | 'exempted' | 'noShow' | 'refused' | 'cancelled';
/** 一张征召令（领地窗口“征召令”页签） */
export interface ConscriptionOrderView {
  id: number;
  /** 发出方（NPC 势力或玩家势力领袖） */
  issuer: PolityKey;
  reason: ConscriptionReason;
  corpId: number;
  musterSystemId: number;
  musterAt: number;
  /** 最低出兵规模（兵力点：星球 10、星系 40、星域 150） */
  minStrength: number;
  /** 免役金（整币；全面战争时为 null = 不能缴） */
  exemptionFee: number | null;
  status: ConscriptionStatus;
  attendedStrength: number;
  issuedAt: number;
}
/** ConscriptionQuery（525）：本军团的征召令（进行中 + 历史） */
export interface ConscriptionQueryRequest {
  history?: boolean;
}
/** ConscriptionRespond（479，M5 预留）：响应（标记出兵）、缴免役金（S14）、拒绝（玩家势力征召附庸只记录） */
export interface ConscriptionRespondRequest {
  orderId: number;
  action: 'attend' | 'exempt' | 'refuse';
}

// ———————————————— 势力任务板（工程决定 20） ————————————————

/** 任务板条目种类：边境战役、防御事件（讨伐来袭）、采购合同份、开疆、复国、玩家势力系统任务 */
export type TaskBoardKind = 'borderCampaign' | 'defense' | 'procurement' | 'expansion' | 'restore' | 'nationTask';
export interface TaskBoardEntryView {
  id: number;
  polity: PolityKey;
  kind: TaskBoardKind;
  title: string;
  /** 目标星系 / 星球（前往） */
  systemId: number | null;
  planetId: number | null;
  /** 共享进度 0～1 */
  progress: number;
  /** 已参加人数与我是否已参加 */
  participants: number;
  joined: boolean;
  /** 预计奖励（贡献、游戏币 F08） */
  reward: { contribution: number; coins: number };
  expiresAt: number | null;
  params?: Record<string, unknown>;
}
/** TaskBoardQuery（530）：不带参数 = 我效忠势力的任务板 */
export interface TaskBoardQueryRequest {
  polity?: PolityKey;
  kind?: TaskBoardKind;
}
/** TaskBoardJoin（531）：参加 / 退出一条任务板条目（采购合同份 = 接一份） */
export interface TaskBoardJoinRequest {
  entryId: number;
  leave?: boolean;
}
/**
 * TaskBoardDeliver（534，2026-12-09 补）：交付物资，二选一——
 * - contractId + shares：NPC 采购合同（《经济与产业设计》8.4），停靠在合同空间站，从本人机库按大类折算交 shares 份，
 *   物品进 NPC 物资库，按份付 份数 × 每份数量 × 单价（F03）；效忠合同所属势力时另发同阶势力任务贡献。
 * - entryId + quantity：玩家势力“物资交付”任务板条目（PvE 5.8），停靠在势力核心空间站，从本人机库交 quantity 件进势力仓库，
 *   推进共享进度（记本人份额），满了按份额发奖励。
 */
export interface TaskBoardDeliverRequest {
  contractId?: number;
  shares?: number;
  entryId?: number;
  quantity?: number;
  /** 同一次交付重试时沿用，新的交付使用新编号。 */
  requestId?: string;
}
export interface TaskBoardDeliverResult {
  kind: 'procurement' | 'nationTask';
  /** 交出的物品件数 */
  quantity: number;
  /** 采购合同：交了几份、得到的游戏币、贡献 */
  shares?: number;
  /** 采购货款，或玩家势力按参考价即时支付的额外款。 */
  coins?: number;
  contribution?: number;
  /** 合同份数交完 / 任务板条目完成 */
  completed: boolean;
}

// ———————————————— 推送 ————————————————

export type WarChange = 'relations' | 'wars' | 'score' | 'treaty' | 'punitive' | 'conscription' | 'taskBoard' | 'corpWar';
/** WarUpdate（251）：关系、战争分数与厌战度、和约、讨伐预警、征召令、任务板变化 */
export interface WarUpdatePayload {
  changed: WarChange[];
  warIds?: number[];
}

/** 战争分数的来源（8.5：攻占普通星球 10、星系首府 30、星域首府 100、每 1,000 战力值 1、打退讨伐 20） */
export type WarScoreReason = 'planet' | 'systemCapital' | 'regionCapital' | 'kill' | 'punitiveRepelled' | 'treaty' | 'gm';

