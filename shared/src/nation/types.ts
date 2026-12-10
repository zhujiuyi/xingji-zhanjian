/**
 * M6 玩家势力（建国、组织、金库、公共贡献库、仓库、分封、兵力配额、借用舰队）的共享类型
 * （《势力爵位与领地系统》第 6、7 章；《宇宙结构与社交设计》9.2；《经济与产业设计》4.9、9.4、9.7；《数据与协议规格》1.4 player_faction*、force_quota；
 * M6 计划工程决定 2、4～7）。消息负载两端共用，字段只追加不改名。贡献、游戏币一律整数；比例写小数；时间一律 UTC 毫秒。
 */
import { FACTIONS, type FactionKey } from '../config/types';
import type { ContributionLedgerEntry, RankLevel } from '../faction/types';
import type { FiefKind } from '../territory/types';

// ———————————————— 势力键（工程决定 2） ————————————————

/**
 * 势力键：四个 NPC 势力的 key，或玩家势力 `pf:<player_faction.id>`。
 * `character.loyalty`、`contribution_account.faction_key`、`rank_record.faction_key`、`fief.faction_key`、`corp.faction_key`、
 * `planet_state.controller_key` 都存它；`FACTIONS` 仍只列 4 个 NPC 势力，遍历势力的地方要显式区分 NPC 与玩家势力。
 */
export type PolityKey = FactionKey | `pf:${number}`;
export const PLAYER_FACTION_PREFIX = 'pf:';

/** 玩家势力编号 → 势力键 */
export function playerFactionKey(id: number): `pf:${number}` {
  return `pf:${id}`;
}
/** 是不是玩家势力键（`pf:<正整数>`） */
export function isPlayerFactionKey(key: string | null | undefined): key is `pf:${number}` {
  return typeof key === 'string' && /^pf:[1-9]\d*$/.test(key);
}
/** 是不是 NPC 势力键 */
export function isNpcFactionKey(key: string | null | undefined): key is FactionKey {
  return typeof key === 'string' && (FACTIONS as string[]).includes(key);
}
/** 玩家势力键 → 编号；不是玩家势力键返回 null */
export function playerFactionIdOf(key: string | null | undefined): number | null {
  return isPlayerFactionKey(key) ? Number(key.slice(PLAYER_FACTION_PREFIX.length)) : null;
}
/** 校验并收窄成势力键（NPC 势力 key 或 `pf:<编号>`），否则 null */
export function parsePolityKey(s: string | null | undefined): PolityKey | null {
  return isNpcFactionKey(s) || isPlayerFactionKey(s) ? s : null;
}

// ———————————————— 组织 ————————————————

/** 玩家势力状态：正常、瓦解（失去全部星球，主体军团流亡）、解散（领袖解散） */
export type NationStatus = 'active' | 'collapsed' | 'dissolved';
/** 建国方式：无主星球建核心 / 带地叛乱（在本军团封地星球上建核心，工程决定 4） */
export type FoundingKind = 'unowned' | 'rebellion';
/** 势力核心状态：部署中、在线、被毁（被毁后冻结宣战、新分封、超级旗舰建造，6.6） */
export type NationCoreState = 'deploying' | 'online' | 'destroyed';

/** 势力职务（9.2）：军务、军需、金库、外交、科技；最低爵位见配置 nation.postMinRank */
export const NATION_POSTS = ['military', 'quartermaster', 'treasury', 'diplomacy', 'tech'] as const;
export type NationPost = (typeof NATION_POSTS)[number];
export const NATION_POST_NAME: Record<NationPost, string> = { military: '军务', quartermaster: '军需', treasury: '金库', diplomacy: '外交', tech: '科技' };

export function canSpendNationPool(member: { leader: boolean; posts: readonly NationPost[] }): boolean {
  return member.leader || member.posts.includes('treasury');
}

/** 建国时的军团职位档（保底爵位用，9.2）：副军团长、其他官员、成员、新成员 */
export type FoundingRoleTier = 'deputy' | 'officer' | 'member' | 'newMember';

/** 势力里的军团：主体军团 / 附庸军团 */
export type NationCorpRole = 'main' | 'vassal';

/** 玩家势力概况（概况页签、星图图例） */
export interface PlayerFactionSummary {
  id: number;
  key: `pf:${number}`;
  name: string;
  leaderId: number;
  leaderName: string;
  mainCorpId: number;
  /** 0～7 级的自定义爵位名称（8 个） */
  rankNames: string[];
  foundedAt: number;
  status: NationStatus;
  foundingKind: FoundingKind;
  /** 建国前效忠的 NPC 势力（带地叛乱的原势力） */
  originFaction: FactionKey | null;
  planetCount: number;
  core: { structureId: number | null; planetId: number | null; state: NationCoreState | null };
  /** 星图着色（工程决定 2：玩家势力各一色，任务 14 分配） */
  color?: string;
  accent?: string;
}

/** 势力里的一支军团 */
export interface NationCorpView {
  corpId: number;
  name: string;
  ticker: string;
  role: NationCorpRole;
  leaderId: number;
  leaderName: string;
  leaderRank: RankLevel;
  memberCount: number;
  joinedAt: number;
  /** 兵力配额（附庸军团，工程决定 7） */
  quotaPoints: number;
}

/** 任职记录 */
export interface NationPostView {
  charId: number;
  name: string;
  post: NationPost;
  appointedAt: number;
  /** 金库职务的每日取款额度（整币；其他职务为 null） */
  dailyLimit: number | null;
}

/** NationQuery 的回应（势力窗口“玩家势力”页签；不在玩家势力里时 nation 为 null） */
export interface NationView {
  nation: PlayerFactionSummary | null;
  /** 我在本势力的爵位、职务、是否领袖 */
  me: { rank: RankLevel; rankName: string; posts: NationPost[]; leader: boolean } | null;
  corps: NationCorpView[];
  posts: NationPostView[];
  /** 金库余额（整币）与欠款（维持费、军饷扣不够时记欠款，工程决定 7） */
  treasury: { balance: number; arrears: number } | null;
  /** 公共贡献库可用余额（contribution_account.owner_type = factionPool） */
  pool: number | null;
  /** 每日维持费 S11、军饷 S09 预估（整币） */
  upkeepPerDay: number | null;
  wagesPerDay: number | null;
  /** 兵力上限 / 已用（兵力点，7.2） */
  force: { cap: number; used: number; quotaAllocated: number } | null;
  /** 领袖设定的价格：配额（点 / 兵力点 / 周）、借用（点 / 兵力点 / 天）、物资交付额外付款比例（0～1） */
  prices: { quotaPerWeek: number; loanPerDay: number; materialDeliveryPayRatio: number } | null;
  // —— M6 任务 5 追加 ——
  /** 超级船坞（势力核心的附加设施，加装 7 天）：null = 没有加装 */
  superShipyard?: { state: NationSuperShipyardState; endsAt: number | null } | null;
  /** 可以加装时的套件，由领袖从势力仓库或核心站的个人机库投入 */
  superShipyardKit?: { itemId: number; source: 'warehouse' | 'hangar' } | null;
  /** 待对方确认的禅让（领袖发起；只有领袖和被禅让者看得到） */
  abdicate?: { toCharId: number; toName: string; expiresAt: number } | null;
  /** 核心被毁后的限制（6.6）：不能宣战、不能新分封、不能建造超级旗舰，直到在本势力星球上重建 */
  restricted?: boolean;
  // —— M6 任务 6 追加 ——
  /** 本势力控制的领土与分封状态（星球、首府被控制的星系、首府星系被控制的星域） */
  fiefs?: NationFiefEntry[];
}

/** 分封页签的一行（M6 任务 6） */
export interface NationFiefEntry {
  kind: FiefKind;
  targetId: number;
  name: string;
  /** 封地行编号（从没分封过的为 null） */
  fiefId: number | null;
  holder: { corpId: number; name: string; ticker: string } | null;
  /** 每周贡献部分（领袖设定；没设 = 标准值）、标准值与可设范围 */
  tributeContribution: number;
  standard: number;
  range: { min: number; max: number };
  /** 游戏币部分 = 该封地星球税收的比例（0～0.5） */
  coinShare: number;
  /** 领袖收回的生效时刻（24 小时后；null = 没有发起） */
  revokeAt: number | null;
  /** 受封需要的军团长爵位 */
  minRank: number;
}

// ———————————————— 请求 ————————————————

/** NationQuery（500）：不带参数 = 自己的势力；带 factionId 查别的玩家势力的公开概况 */
export interface NationQueryRequest {
  factionId?: number;
}

/** NationFoundPreview（501）：在某颗星球部署势力核心前预览（条件、换算、带走的封地） */
export interface NationFoundPreviewRequest {
  planetId: number;
}
/** 不能建国的原因（界面按代码显示） */
export type NationFoundBlock =
  | 'notCorpLeader'
  | 'rankTooLow'
  | 'alreadyHasCore'
  | 'alreadyNation'
  | 'planetNotUnowned'
  | 'guardsPresent'
  | 'guardWindowExpired'
  | 'notOwnFief'
  | 'protectedZone'
  | 'slotTaken';
export interface NationFoundPreviewMember {
  charId: number;
  name: string;
  roleTier: FoundingRoleTier | 'leader';
  /** 历史转入原军团贡献池的总量（= 新势力累计贡献，工程决定 4） */
  poolInflow: number;
  floorRank: RankLevel;
  /** 换算结果 = max(门槛换算, 保底) ；领袖 = 7 */
  rank: RankLevel;
}
export interface NationFoundPreview {
  planetId: number;
  kind: FoundingKind;
  blocks: NationFoundBlock[];
  /** 势力核心造价（整币）与部署时间（s） */
  price: number;
  deployTimeS: number;
  members: NationFoundPreviewMember[];
  /** 原军团贡献池余额（转入公共贡献库） */
  poolBalance: number;
  /** 带地叛乱带走的封地；无主星球建国时为空（原封地被收回） */
  carriedFiefs: { fiefId: number; kind: FiefKind; targetId: number; name: string }[];
  revokedFiefs: { fiefId: number; kind: FiefKind; targetId: number; name: string }[];
  /** 会被收回的专属舰数（复用 M4 离开势力流程）与补偿（F06） */
  exclusiveShips: { count: number; refund: number };
}

/** PlayerFactionAction（502，沿用规格名）：领袖与职务操作 */
export type PlayerFactionActionRequest =
  | { action: 'rename'; name: string }
  | { action: 'rankNames'; names: string[] }
  | { action: 'appoint'; charId: number; post: NationPost; dailyLimit?: number }
  | { action: 'dismiss'; charId: number; post: NationPost }
  | { action: 'enfeoff'; kind: FiefKind; targetId: number; corpId: number }
  | { action: 'revoke'; fiefId: number }
  | { action: 'tributeRate'; fiefId: number; contribution: number; coinShare: number }
  | { action: 'accent'; color:string }
  | { action: 'prices'; quotaPerWeek?: number; loanPerDay?: number; taskRewardRatio?: number; materialDeliveryPayRatio?: number }
  | { action: 'abdicate'; toCharId: number }
  | { action: 'abdicateAccept' | 'abdicateDecline' }
  | { action: 'dissolve' }
  // —— M6 任务 5 追加：在势力核心上加装超级船坞（套件在势力仓库或领袖在核心空间站的机库里） ——
  | { action: 'superShipyard'; itemId: number; useContributionPool?: boolean }
  | { action: 'replicaList' | 'fusionList' }
  | { action: 'replicaStart'; shipType: string; useContributionPool?: boolean }
  | { action: 'replicaInvest'; projectId: number }
  | { action: 'replicaCheckout' | 'replicaReturn' | 'replicaRecall'; itemId: number }
  | ({ action: 'fusionResearch' } & import('./fusion').FusionResearchRequest);

/** NationMembership（503）：军团申请加入 / 退出，领袖批准 / 拒绝 / 开除 */
export type NationMembershipRequest =
  | { action: 'list' }
  | { action: 'apply'; factionId: number }
  | { action: 'cancel' }
  | { action: 'approve' | 'reject'; corpId: number }
  | { action: 'kick'; corpId: number }
  | { action: 'leave' };

/** NationTreasury（504）：金库查询、取款（金库职务按每日额度）、存款、流水 */
export type NationTreasuryRequest =
  | { action: 'query'; page?: number }
  | { action: 'withdraw'; amount: number }
  | { action: 'deposit'; amount: number }
  | { action: 'poolLedger'; page?: number };

/** NationWarehouse（505）：势力仓库（`location_type = factionHangar`）的查询、标价、兑换、捐献（工程决定 5） */
export type NationWarehouseRequest =
  | { action: 'query' }
  | { action: 'setPrice'; typeKey: string; contribution: number; coins: number }
  | { action: 'exchange'; typeKey: string; quantity: number }
  | { action: 'donate'; itemIds?: number[]; coins?: number };

/** 仓库条目（兑换标价：参考价 = 基准价 ÷ 7,000 点，领袖设 100%～300%） */
export interface NationWarehouseEntry {
  typeKey: string;
  quantity: number;
  refPrice: number;
  price: { contribution: number; coins: number } | null;
}

/** ForceQuotaApply（506）：附庸军团申领 / 退还兵力配额（爵位档 6 / 40 / 200 / 600，按周付可用贡献） */
export type ForceQuotaApplyRequest = { action: 'query' } | { action: 'apply'; points: number } | { action: 'release' };
export interface ForceQuotaView {
  corpId: number;
  points: number;
  pricePerWeek: number;
  paidUntil: number;
  /** 按军团长爵位可申领的上限 */
  maxPoints: number;
}

/** FleetLoan（507）：按天借用势力舰队（单价 0～10 点 / 兵力点 / 天，默认 3） */
export type FleetLoanRequest = { action: 'query' } | { action: 'borrow'; fleetId: number; days: number } | { action: 'return'; loanId: number };
export interface FleetLoanView {
  id: number;
  fleetId: number;
  fleetName: string;
  borrowerId: number;
  borrowerName: string;
  strength: number;
  pricePerDay: number;
  startedAt: number;
  paidUntil: number;
  status: 'active' | 'returned' | 'expired';
}

/** FleetLoan（507）的回应（M6 任务 6）：借用记录、可借的势力直属舰队、我的可借上限（兵力点）与单价 */
export interface FleetLoanListView {
  loans: FleetLoanView[];
  fleets: { fleetId: number; name: string; systemId: number; strength: number }[];
  maxPoints: number;
  pricePerDay: number;
  maxDays: number;
}

// ———————————————— 推送 ————————————————

/** NationUpdate（250）的变化种类 */
export type NationChange =
  | 'founding'
  | 'org'
  | 'corps'
  | 'posts'
  | 'treasury'
  | 'pool'
  | 'warehouse'
  | 'development'
  | 'fiefs'
  | 'quota'
  | 'loan'
  | 'core'
  | 'status';
/** NationUpdate（250）：玩家势力的组织、金库、仓库、分封、配额、借用、核心、状态变化，客户端按 changed 重新拉取 */
export interface NationUpdatePayload {
  factionId: number;
  changed: NationChange[];
}

// ———————————————— M6 任务 5 追加：回应类型 ————————————————

/** 超级船坞状态：加装中 / 在线 */
export type NationSuperShipyardState = 'deploying' | 'online';

/** 军团加入申请（NationMembership 503） */
export interface NationApplicationView {
  id: number;
  factionId: number;
  factionName: string;
  corpId: number;
  corpName: string;
  ticker: string;
  leaderId: number;
  leaderName: string;
  memberCount: number;
  createdAt: number;
}
/** NationMembership 的回应：领袖看本势力收到的申请；军团长看自己军团的申请 */
export interface NationMembershipView {
  applications: NationApplicationView[];
  mine: NationApplicationView | null;
}

/** 金库流水的种类：存款、取款、捐献进金库的一半、兑换的游戏币部分、瓦解或解散时转入主体军团 */
export type NationTreasuryLogKind = 'deposit' | 'withdraw' | 'donation' | 'exchange' | 'closing' | 'tribute' | 'quotaRecruit' | 'quotaWages' | 'taskReward' | 'materialDelivery';
export interface NationTreasuryLogEntry {
  id: number;
  kind: NationTreasuryLogKind;
  charId: number | null;
  charName: string | null;
  /** 金库方向：进为正、出为负（整币） */
  amount: number;
  at: number;
}
/** NationTreasury 的回应 */
export interface NationTreasuryView {
  balance: number;
  arrears: number;
  /** 今天还能取多少（领袖不限为 null；没有金库职务为 0） */
  remainingToday: number | null;
  log: NationTreasuryLogEntry[];
  more: boolean;
}
/** NationTreasury poolLedger 的回应：公共贡献库余额与流水 */
export interface NationPoolLedgerView {
  available: number;
  entries: ContributionLedgerEntry[];
  more: boolean;
}

/** NationWarehouse 的回应 */
export interface NationWarehouseView {
  /** 势力仓库所在空间站（核心被毁时为 null） */
  stationId: number | null;
  entries: NationWarehouseEntry[];
  /** 我能不能标价（领袖） */
  canPrice: boolean;
  /** 本周捐献额度（与 NPC 势力捐献共用规则，9.7） */
  donation: { weekUsed: number; weekCap: number };
}
/** 捐献结果 */
export interface NationDonateResult {
  valuation: number;
  points: number;
  /** 游戏币部分：进金库与回收 S16 */
  treasury: number;
  sink: number;
  weekUsed: number;
  weekCap: number;
}
/** 兑换结果（物品进成员在核心空间站的机库） */
export interface NationExchangeResult {
  itemId: number;
  contribution: number;
  coins: number;
}
