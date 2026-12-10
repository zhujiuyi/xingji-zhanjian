/**
 * M5 封地、竞拍、贡赋、星球开发的共享类型（《势力爵位与领地系统》1.2～1.4、第 4 章；《经济与产业设计》9.8、第 10 章；
 * 《舰船装配与战斗设计》9.1；《数据与协议规格》1.4、2.3；M5 计划工程决定 2～10 与拍板 2～5）。
 * 消息负载两端共用，字段只追加不改名。贡献、游戏币一律整数；比例写小数（0.03 = 3%）；时间一律 UTC 毫秒。
 */
import type { FactionKey } from '../config/types';
import type { RankLevel } from '../faction/types';
import type { PlanetKind, ZoneKind } from '../world/starMap';
import type { ColonyAccess } from '../colony/types';

// —— 封地与持有方 ——

/** 封地类型：星球、星系、星域（4.1；层级含义按拍板 2） */
export type FiefKind = 'planet' | 'system' | 'region';
export const FIEF_KINDS: readonly FiefKind[] = ['planet', 'system', 'region'];
export const FIEF_KIND_NAME: Record<FiefKind, string> = { planet: '星球', system: '星系', region: '星域' };
/** 持有当量（工程决定 3）：星球 1、星系 5、星域 20。数值以配置 territory.fiefs[kind].planetEquiv 为准，这里只给界面兜底 */
export const FIEF_PLANET_EQUIV_DEFAULT: Record<FiefKind, number> = { planet: 1, system: 5, region: 20 };

/** 封地持有方：玩家军团 / NPC 贵族（fief.holder_type）。封地只属于军团（工程决定 2） */
export type FiefHolderType = 'corp' | 'noble';
/** 上级链里的一级：军团、贵族，或势力本身（链的终点） */
export type LordType = FiefHolderType | 'faction';

/** 持有方 / 领主的引用（界面显示名字和标识） */
export interface LordRef {
  type: LordType;
  /** 军团编号 / 贵族编号；势力为 0 */
  id: number;
  name: string;
  /** 军团简称（贵族、势力没有） */
  ticker?: string;
  faction: FactionKey;
  /** 军团长或贵族的爵位级（势力没有） */
  rank?: RankLevel;
}

/** 封地状态视图（我的封地页签、层级树） */
export interface FiefView {
  id: number;
  kind: FiefKind;
  /** 星球 / 星系 / 星域编号 */
  targetId: number;
  name: string;
  faction: FactionKey;
  holder: LordRef;
  acquiredAt: number;
  /** 本军团第几块（按取得先后，工程决定 3），贵族持有为 null */
  nth: number | null;
  /** 贡赋系数 1 + 0.15 × (n − 1) */
  tributeMultiplier: number;
  /** 上级（星球 → 星系 → 星域 → 势力，取最近一级已封出的） */
  liege: LordRef;
  /** 直接下级封地编号（层级树用） */
  vassalFiefIds: number[];
  /** 直接持有的星球（拍板 2：星系 / 星域封地含其中没有单独封出的星球） */
  directPlanetIds: number[];
}

/** 持有当量与上限（工程决定 3；出价时领先中的拍品也计入） */
export interface HoldingView {
  /** 已持有的星球当量 */
  held: number;
  /** 领先中的拍品的星球当量 */
  leading: number;
  cap: number;
  /** 军团长爵位基础（男爵 2、子爵 4、伯爵 10、侯爵 15、公爵 40） */
  capBase: number;
  /** 近 30 天转入贡献池的量 ÷ 10,000（向下取整） */
  capFromPool: number;
  pool30d: number;
}

/** 领地仓库（工程决定 8）：本军团办公室所在空间站 + 仓库分区 */
export interface WarehouseRef {
  stationId: number;
  stationName: string;
  /** 军团机库分区 1～6 */
  division: number;
}

/** 领地设置（每个军团一份，territory_settings；设置要 fief.develop / fief.tax） */
export interface TerritorySettingsView {
  warehouse: WarehouseRef | null;
  /** 封地星系内 NPC 空间站的交易附加税 0～3%（5.4，工程决定 10） */
  marketSurcharge: number;
  /** 生产税加收 0～5%（4.6，另有设施费中 1% 自动转给领主） */
  productionSurcharge: number;
  /** 本军团封地星球上殖民地的出口税 0～15%（2.5，工程决定 11） */
  colonyExportTax: number;
  /** 殖民地准入 */
  colonyAccess: ColonyAccess;
}

/** TerritorySettings（478）请求：只改给出的字段 */
export interface TerritorySettingsRequest {
  warehouse?: { stationId: number; division: number } | null;
  marketSurcharge?: number;
  productionSurcharge?: number;
  colonyExportTax?: number;
  colonyAccess?: ColonyAccess;
}

/** TerritoryQuery（470）的回应：领地窗口“我的封地”页签 */
export interface TerritoryView {
  /** 所在军团；没有军团为 null（此时其余字段为空） */
  corp: { id: number; name: string; ticker: string; faction: FactionKey; leaderRank: RankLevel } | null;
  fiefs: FiefView[];
  holding: HoldingView | null;
  settings: TerritorySettingsView | null;
  /** 军团贡献池可用贡献（有 pool.view 才给） */
  poolAvailable: number | null;
  /** 本人在本军团的相关权限 */
  can: { develop: boolean; tax: boolean; defense: boolean; spend: boolean };
}

/** FiefReturn（477）请求：领主主动退还封地，进入下一批拍品（工程决定 4） */
export interface FiefReturnRequest {
  fiefId: number;
}

// —— 星球归属查询（右键“查看领地”、星图） ——

/** 星球开发方向（1.4）：人口、产业、科研、防御；键名与 PlanetDef.potentials 一致 */
export type DevDirection = 'pop' | 'ind' | 'res' | 'def';
export const DEV_DIRECTIONS: readonly DevDirection[] = ['pop', 'ind', 'res', 'def'];
export const DEV_DIRECTION_NAME: Record<DevDirection, string> = { pop: '人口', ind: '产业', res: '科研', def: '防御' };
export type DevLevels = Record<DevDirection, number>;

/** PlanetInfoQuery（471）请求 */
export interface PlanetInfoQueryRequest {
  planetId: number;
}

/** PlanetInfoQuery 的回应：归属、领主、开发度（攻占状态 M6） */
export interface PlanetTerritoryInfo {
  planetId: number;
  name: string;
  systemId: number;
  regionId: number;
  type: PlanetKind;
  zone: ZoneKind;
  /** 所属势力（无主区、万象为 null） */
  faction: FactionKey | null;
  /** 直接持有者（包含它的最低一级封地的持有者）；NPC 直辖、无主为 null */
  holder: LordRef | null;
  /** 直接持有者所在的封地 */
  fiefId: number | null;
  /** 上级链：从直接持有者的上级到势力（不含直接持有者） */
  lords: LordRef[];
  levels: DevLevels;
  caps: DevLevels;
  /** 正在建设的方向 */
  building: { direction: DevDirection; targetLevel: number; endsAt: number } | null;
  /** 这颗星球（或它所在的星系、星域）有正在进行的拍卖 */
  auctionLotId: number | null;
}

/** TerritoryMapQuery（472）请求：按星域取（缺省 = 全部势力封地区） */
export interface TerritoryMapQueryRequest {
  regionId?: number;
}

/** 星图领土着色（任务 18）：每个星系的星系封地持有者、星域持有者和星球持有者 */
export interface TerritoryMapView {
  regions: { regionId: number; holder: LordRef | null }[];
  systems: { systemId: number; holder: LordRef | null }[];
  planets: { planetId: number; holder: LordRef | null; devTotal: number }[];
  /** M6 任务 14：领土控制层（全部星系的控制者与当前安全等级；玩家势力的名字和星图颜色） */
  control?: TerritoryControlView;
}

/** 星图的控制者着色与安全等级（M6 工程决定 3） */
export interface TerritoryControlView {
  /** 控制者是势力键（NPC 势力 key 或 pf:<编号>），无主为 null；security 是按控制者算出的当前值 */
  systems: { systemId: number; controller: string | null; security: number }[];
  /** 出现过的玩家势力 */
  polities: { key: string; name: string; color: string }[];
}

// —— 竞拍（4.2；工程决定 4、5；拍板 3、4） ——

/** 拍品状态：进行中、已成交、流拍（进下一批） */
export type AuctionStatus = 'open' | 'settled' | 'unsold';
/** 拍品来源：开服第一批、每周新开放、收回、领主退还、上周流拍 */
export type AuctionSource = 'initial' | 'batch' | 'revoked' | 'returned' | 'unsold';

/** 不能出价的原因（界面灰显） */
export type AuctionBlockReason = 'noCorp' | 'rank' | 'cap' | 'permission' | 'faction' | 'closed' | 'leading';

export interface AuctionLotView {
  id: number;
  kind: FiefKind;
  targetId: number;
  name: string;
  faction: FactionKey;
  regionId: number;
  source: AuctionSource;
  status: AuctionStatus;
  startsAt: number;
  /** 截止时刻（防卡秒延时后会推后） */
  endsAt: number;
  startPrice: number;
  /** 当前领先价；没人出价为 null */
  topBid: number | null;
  /** 领先者（军团或贵族） */
  topBidder: LordRef | null;
  /** 下一次最低出价（当前价 × 1.05，至少 +100；没人出价时为起拍价） */
  minNextBid: number;
  /** 本军团是否领先、冻结在托管里的贡献 */
  myLeading: boolean;
  myFrozen: number;
  bidCount: number;
  /** 本军团能否出价；不能时给原因 */
  blocked: AuctionBlockReason | null;
  /** 星球拍品：类型和四方向潜力、开发等级（估值参考） */
  planet?: { type: PlanetKind; potentials: DevLevels; levels: DevLevels };
}

export interface AuctionBidView {
  at: number;
  bidder: LordRef;
  amount: number;
}

/** AuctionQuery（473）请求：不带 lotId 列出本势力进行中的拍品；带 lotId 时附出价记录 */
export interface AuctionQueryRequest {
  lotId?: number;
}

export interface AuctionListView {
  /** 本批开拍的周（周一 UTC 05:00） */
  weekStart: number;
  lots: AuctionLotView[];
  /** 带 lotId 查询时的出价记录（新的在前） */
  bids?: AuctionBidView[];
  holding: HoldingView | null;
  poolAvailable: number | null;
}

/** AuctionBid（474）请求：从军团贡献池出价（要 pool.spend），整数 */
export interface AuctionBidRequest {
  lotId: number;
  amount: number;
}

export interface AuctionBidResult {
  lot: AuctionLotView;
  poolAvailable: number;
}

// —— 贡赋（4.5；工程决定 7） ——

/** 账单状态：未缴清、已缴清、已逾期（下周一仍没缴清） */
export type TributeBillStatus = 'open' | 'paid' | 'overdue';

export interface TributeBillView {
  id: number;
  fiefId: number;
  fiefName: string;
  kind: FiefKind;
  /** 账单所属周（周一 UTC 05:00） */
  week: number;
  multiplier: number;
  contribution: { due: number; paid: number };
  /** 资源（燃料棒、口粮等）：物品 key → 应缴 / 已缴 */
  resources: { typeKey: string; due: number; paid: number }[];
  status: TributeBillStatus;
  /** 这块封地当前连续欠缴的周数（满 3 周收回） */
  overdueWeeks: number;
  paidAt: number | null;
}

/** TributeQuery（475）的回应 */
export interface TributeView {
  bills: TributeBillView[];
  /** 本周从下级收到的留存（贡献、资源），界面汇总显示 */
  received: { week: number; contribution: number; resources: Record<string, number> };
}

/** TributePay（476）请求：手动补缴一张账单（从贡献池和领地仓库尽量扣） */
export interface TributePayRequest {
  billId: number;
}

export interface TributePayResult {
  bill: TributeBillView;
}

// —— 星球开发（第 10 章；工程决定 9；拍板 5） ——

/** 下一级的开发投入（10.1；时间已按开工人的领地治理折算） */
export interface PlanetDevCost {
  targetLevel: number;
  /** 方向专用高级品 key 与数量 */
  specialItem: string;
  specialQty: number;
  /** 中级品（任选）合计数量 */
  midQty: number;
  coins: number;
  buildTimeS: number;
}

/** 防御开发数值（《舰船装配与战斗设计》9.1 × 星球系数，M5 只计算和显示） */
export interface DefenseStatsView {
  planetCoef: number;
  shieldEhp: number;
  heavyTurrets: number;
  aaTurrets: number;
  garrisonCap: number;
  captureTimeS: number;
}

export interface PlanetDevProjectView {
  id: number;
  planetId: number;
  direction: DevDirection;
  targetLevel: number;
  startedAt: number;
  endsAt: number;
  startedBy: number;
}

/** 一颗星球的开发页（领地窗口“星球开发”页签） */
export interface PlanetDevView {
  planetId: number;
  name: string;
  type: PlanetKind;
  levels: DevLevels;
  caps: DevLevels;
  potentials: DevLevels;
  project: PlanetDevProjectView | null;
  /** 各方向下一级的投入；已满级为 null */
  nextCost: Record<DevDirection, PlanetDevCost | null>;
  /** 各方向每天的维持物资（按等级累加）、连续缺货天数、是否暂停产出 */
  upkeep: Record<DevDirection, { items: Record<string, number>; shortDays: number; paused: boolean }>;
  output: {
    /** 人口税收（每天，F07 进军团主账户） */
    taxPerDay: number;
    /** 科研每天产出的通用研究数据 */
    researchDataPerDay: number;
    /** 产业加成：本星球殖民地开采、本星球玩家建筑的制造时间和精炼产率（拍板 5） */
    industry: { colonyYield: number; manufactureTime: number; refineYield: number };
    /** 科研加成：本星球玩家建筑的研究时间、发明成功率 */
    research: { researchTime: number; inventionChance: number };
    defense: DefenseStatsView;
  };
}

/** PlanetDevQuery（480）请求：不带 planetId 列出本军团直接持有的全部星球 */
export interface PlanetDevQueryRequest {
  planetId?: number;
  scope?: 'nation';
}

export interface PlanetDevListView {
  planets: PlanetDevView[];
}

/** PlanetDevelop（481）请求：开工（要 fief.develop），物资和游戏币一次扣清，开工后不能取消 */
export interface PlanetDevelopRequest {
  planetId: number;
  direction: DevDirection;
  /** 中级品任选：物品 key → 数量，合计必须等于 midQty */
  midItems: Record<string, number>;
  /** 本次看到的目标级。界面用来避免按已经更新的造价再次开工。 */
  targetLevel?: number;
  useContributionPool?: boolean;
}

export interface PlanetDevelopResult {
  planet: PlanetDevView;
}

// —— 推送 ——

/** TerritoryUpdate 的变化种类，客户端据此重新拉取对应页签 */
export type TerritoryChange = 'fiefs' | 'auction' | 'tribute' | 'planetDev' | 'settings';

/** TerritoryUpdate（240）负载 */
export interface TerritoryUpdatePayload {
  changed: TerritoryChange[];
  /** 拍品变化（出价、被超、延时、截止）时直接带上最新视图 */
  lots?: AuctionLotView[];
  /** 归属或开发度变化的星球（星图着色刷新） */
  planetIds?: number[];
}
