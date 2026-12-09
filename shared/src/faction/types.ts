/**
 * M4 效忠、贡献、爵位、势力商店、捐献、声望的共享类型（《势力爵位与领地系统》第 3 章、2.3、第 5 章；
 * 《成长、探索与 PvE 设计》5.1、5.5、5.6、5.9；《经济与产业设计》9.3、9.8；《数据与协议规格》1.2 standing、1.3 contribution_*）。
 * 消息负载两端共用，字段只追加不改名。贡献一律整数。
 */
import type { FactionKey } from '../config/types';

/** 爵位级 0～7：平民、公民、勋士、男爵、子爵、伯爵、侯爵、公爵（3.4；四个势力叫法不同，名称在配置 faction.rankNames） */
export type RankLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
export const RANK_COUNT = 8;
/** 通用键（代码里用，界面显示按势力叫法） */
export const RANK_KEYS = ['commoner', 'citizen', 'knight', 'baron', 'viscount', 'count', 'marquis', 'duke'] as const;
export type RankKey = (typeof RANK_KEYS)[number];

/** 代理人部门（5.1）：军务、后勤、工务、研究、情报 */
export type AgentDept = 'military' | 'logistics' | 'works' | 'research' | 'intel';
export const AGENT_DEPTS: readonly AgentDept[] = ['military', 'logistics', 'works', 'research', 'intel'];
export const AGENT_DEPT_NAME: Record<AgentDept, string> = { military: '军务', logistics: '后勤', works: '工务', research: '研究', intel: '情报' };

/** 势力声望的对象（5.9）：四个 NPC 势力 + 万象商会 */
export type StandingTarget = FactionKey | 'wanxiang';

/**
 * 贡献变化的来源（contribution_ledger.source）。
 * 只有 penalty 会减少累计贡献；shop / hire / pool / auction / tribute 只减可用贡献。
 */
export type ContributionSource =
  | 'mission' // 势力任务（含故事线）
  | 'daily' // 每日委托 3 个全完成
  | 'weekly' // 每周军令
  | 'tutorial' // 教程链
  | 'anomaly' // 本势力领土内的异常空间
  | 'raid' // 本势力领土附近的团队空间每周首领奖
  | 'war' // 边境战争
  | 'defense' // 防御事件
  | 'donation' // 物资捐献
  | 'shop' // 势力商店兑换（花可用贡献）
  | 'hire' // 用贡献雇佣 NPC
  | 'pool' // 转入军团贡献池（个人可用 → 池子）
  | 'auction' // 竞拍封地（M5）
  | 'tribute' // 贡赋（M5）
  | 'tributeRetain' // 贡赋逐级留存进上级军团贡献池（M5，只加可用贡献）
  | 'restore' // 回归时恢复冻结的累计贡献（3.5）
  | 'penalty' // 受罚
  | 'gm'
  // —— M6 追加（工程决定 22）——
  | 'founding' // 建国换算：累计贡献 = 历史转入原军团贡献池的总量（只加累计）；原军团贡献池余额转入公共贡献库
  | 'factionPool' // 进出玩家势力公共贡献库（contribution_account.owner_type = factionPool）：贡赋入库、势力级支出销毁
  | 'quota' // 申领兵力配额的周费（只减可用）
  | 'fleetLoan' // 按天借用势力舰队的日费（只减可用）
  | 'exchange' // 玩家势力仓库兑换（只减可用）
  | 'conscription' // 响应征召的战争贡献（4.9、PvE 5.5）
  | 'capture' // 攻占 / 守住星球、开疆拓土的贡献（按参与度分）
  | 'restoreNation'; // 亡国后复国任务的贡献（8.8）

/** 贡献账户（contribution_account）：累计只增不减（受罚除外），可用随获得同步增加、花掉减少（3.2） */
export interface ContributionView {
  cumulative: number;
  available: number;
}

/** 其他势力里冻结的爵位（转投、退籍后保留，回归时恢复，3.1、3.5） */
export interface FrozenRankView {
  faction: FactionKey;
  rank: RankLevel;
  cumulative: number;
}

/** FactionQuery 的回应（势力窗口：爵位与进度、两个账户、捐献、声望、转投 / 退籍） */
export interface FactionView {
  origin: FactionKey;
  /** 当前效忠的势力；自由人为 null */
  loyalty: FactionKey | null;
  rank: RankLevel;
  rankName: string;
  /** 下一级（已是公爵为 null） */
  next: { rank: RankLevel; name: string; threshold: number } | null;
  contribution: ContributionView;
  frozen: FrozenRankView[];
  /** 转投 / 重新效忠的冷却截止（UTC 毫秒，没有为 null） */
  rejoinCooldownUntil: number | null;
  /** 本周捐献已折算 / 上限（5.5：500 × (爵位级 + 1)，公爵 4,000） */
  donation: { weekUsed: number; weekCap: number };
  /** 本势力各部门声望 0～10（每级该部门任务奖励 +2%） */
  deptStandings: Record<AgentDept, number>;
  /** 对四个势力和万象商会的声望 −10～+10（5.9） */
  standings: Record<StandingTarget, number>;
  /** 当前爵位已解锁的功能（文本，界面列出；“后续版本”的项带 later = true） */
  unlocks: { text: string; later?: boolean }[];
}

/** ContributionLedgerQuery：贡献流水分页 */
export interface ContributionLedgerQueryPayload {
  beforeId?: number;
}
export interface ContributionLedgerEntry {
  id: number;
  faction: FactionKey;
  deltaCumulative: number;
  deltaAvailable: number;
  cumulativeAfter: number;
  availableAfter: number;
  source: ContributionSource;
  refType: string | null;
  refId: number | null;
  at: number;
}
export interface ContributionLedgerPage {
  entries: ContributionLedgerEntry[];
  more: boolean;
}

/** 势力商店的一项（配置 factionShop + 角色条件算出的可兑换状态） */
export interface FactionShopItemView {
  /** 商店条目 key */
  key: string;
  typeKey: string;
  /** 每份数量 */
  quantity: number;
  /** 可用贡献价 */
  contribution: number;
  /** 游戏币部分（S07） */
  coins: number;
  minRank: RankLevel;
  /** 部门商店：需要的部门声望 */
  deptStanding?: { dept: AgentDept; level: number };
  /** 不能兑换的原因（null = 可以） */
  blocked: string | null;
}
/** FactionShopQuery：本势力商店（停靠本势力空间站时可兑换，否则只读） */
export interface FactionShopView {
  faction: FactionKey;
  items: FactionShopItemView[];
}
/** FactionShopBuy：兑换 count 份，物品进停靠空间站的机库 */
export interface FactionShopBuyPayload {
  key: string;
  count: number;
}

/** 捐献的物品（停靠空间站机库里的） */
export interface DonateItem {
  itemId: number;
  quantity: number;
}
/** FactionDonateQuote / FactionDonate：估价取 min(参考价, 基准价)，每 7,000 币折 1 点，周上限截断（9.3） */
export interface FactionDonatePayload {
  items: DonateItem[];
}
export interface FactionDonateResult {
  /** 估价合计（整币） */
  valuation: number;
  /** 折算贡献（已按周上限截断） */
  points: number;
  weekUsed: number;
  weekCap: number;
}
/** FactionJoin：转投或自由人重新效忠（30 天冷却，原势力爵位冻结、专属舰收回） */
export interface FactionJoinPayload {
  faction: FactionKey;
}
