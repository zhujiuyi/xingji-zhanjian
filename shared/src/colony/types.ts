/**
 * M5 殖民地（行星开发）与行星产品的共享类型（《经济与产业设计》1.6、2.5、3.2；《宇宙结构与社交设计》7.1；
 * 《数据与协议规格》2.3 ColonyEdit；M5 计划工程决定 11）。
 * 消息负载两端共用，字段只追加不改名。浓度一律写 0～1 的小数；时间一律 UTC 毫秒。
 */
import type { PlanetKind } from '../world/starMap';

/** 行星产品等级：0 原料、1 初级品、2 中级品、3 高级品（1.6） */
export type PlanetaryTier = 0 | 1 | 2 | 3;
export const PLANETARY_TIER_NAME: Record<PlanetaryTier, string> = { 0: '原料', 1: '初级品', 2: '中级品', 3: '高级品' };

/** 殖民地设施（2.5）：指挥中心、开采头、初级 / 中级 / 高级加工厂、仓储、发射台 */
export type ColonyFacilityKind = 'command' | 'extractor' | 'basicPlant' | 'advancedPlant' | 'highTechPlant' | 'storage' | 'launchpad';
export const COLONY_FACILITY_KINDS: readonly ColonyFacilityKind[] = ['command', 'extractor', 'basicPlant', 'advancedPlant', 'highTechPlant', 'storage', 'launchpad'];
export const COLONY_FACILITY_NAME: Record<ColonyFacilityKind, string> = {
  command: '指挥中心',
  extractor: '开采头',
  basicPlant: '初级加工厂',
  advancedPlant: '中级加工厂',
  highTechPlant: '高级加工厂',
  storage: '仓储',
  launchpad: '发射台',
};

/** 开采程序时长（天）：1 天 ×1.2、3 天 ×1.0、7 天 ×0.85、14 天 ×0.7（系数在配置 colony.programs） */
export type ExtractionProgramDays = 1 | 3 | 7 | 14;

/** 殖民地准入（领主设定，工程决定 11）：所有人 / 同势力 / 本军团和友好 / 关闭 */
export type ColonyAccess = 'all' | 'faction' | 'corpFriendly' | 'closed';
export const COLONY_ACCESS_NAME: Record<ColonyAccess, string> = { all: '所有人', faction: '同势力', corpFriendly: '本军团和友好', closed: '关闭' };

/** 浓度图：每颗星球每种原料一张 12 格（同一星球所有殖民者共用） */
export interface ConcentrationMap {
  planetId: number;
  /** 原料物品 key */
  resource: string;
  /** 每格浓度 0～1（下限 0.3） */
  cells: number[];
  /** 正在被开采的格（所有殖民者的开采头，界面标记） */
  extracting: number[];
  /** 每格的开服初始浓度（停采只恢复到这个值；M5 任务 7 追加） */
  initial?: number[];
}

/** 开采头的状态 */
export interface ExtractorView {
  resource: string;
  cell: number;
  programDays: ExtractionProgramDays;
  startedAt: number;
  /** 程序结束时刻（结束后需要上线重启） */
  endsAt: number;
  /** 当前每小时产量（300 × 浓度 × 程序系数 × (1 + 产业加成)） */
  ratePerHour: number;
}

/** 加工厂的状态 */
export interface PlantView {
  /** 行星配方 key（产品 key）；没设置为 null */
  recipeKey: string | null;
  /** 当前周期开始时刻；缺料或停产为 null */
  cycleStartedAt: number | null;
  cycleS: number;
}

export interface ColonyFacilityView {
  id: number;
  kind: ColonyFacilityKind;
  extractor?: ExtractorView;
  plant?: PlantView;
}

/** 一个殖民地 */
export interface ColonyView {
  id: number;
  planetId: number;
  planetName: string;
  systemId: number;
  planetType: PlanetKind;
  commandLevel: number;
  slotsUsed: number;
  slotsMax: number;
  facilities: ColonyFacilityView[];
  /** 仓储内的产品：物品 key → 数量 */
  storage: { items: Record<string, number>; usedM3: number; capM3: number };
  launchpad: { items: Record<string, number>; usedM3: number; capM3: number };
  /** 产出结算到的时刻（每小时结算，查询时惰性补算） */
  settledAt: number;
  /** 这颗星球当前的出口税率（NPC 直辖 5%、贵族封地 10%、玩家封地按领主设定） */
  exportTaxRate: number;
  /** 进行中的转运 */
  transfers: ColonyTransferView[];
}

export interface ColonyTransferView {
  id: number;
  /** up：发射台 → 轨道货站（收出口税）；down：轨道货站 → 发射台 */
  direction: 'up' | 'down';
  items: Record<string, number>;
  arrivesAt: number;
}

/** ColonyQuery（482）请求：不带参数列出本人全部殖民地 */
export interface ColonyQueryRequest {
  colonyId?: number;
}

export interface ColonyListView {
  colonies: ColonyView[];
  /** 殖民地上限 1 + 行星开发技能等级 */
  max: number;
  /** NPC 空间站行星加工作业（进行中和最近交付的，M5 任务 7 追加） */
  stationJobs?: StationProcessJobView[];
}

/** ColonyEdit（483）请求（《数据与协议规格》2.3 沿用名） */
export type ColonyEditRequest =
  | { op: 'establish'; planetId: number }
  | { op: 'abandon'; colonyId: number }
  | { op: 'upgradeCommand'; colonyId: number }
  | { op: 'build'; colonyId: number; kind: Exclude<ColonyFacilityKind, 'command'> }
  | { op: 'demolish'; colonyId: number; facilityId: number }
  | { op: 'setExtractor'; colonyId: number; facilityId: number; resource: string; cell: number; programDays: ExtractionProgramDays }
  | { op: 'setRecipe'; colonyId: number; facilityId: number; recipeKey: string | null }
  /** M5 任务 7 追加：仓储与发射台之间搬运（即时；目标容量不够整笔拒绝） */
  | { op: 'moveItems'; colonyId: number; to: 'storage' | 'launchpad'; items: Record<string, number> }
  /** M5 任务 7 追加：NPC 空间站“行星加工”（停靠在有工业服务的 NPC 空间站，投入从本站机库扣；只开放中级、高级品配方） */
  | { op: 'stationProcess'; recipeKey: string; runs: number };

export interface ColonyEditResult {
  /** 放弃后为 null（stationProcess 也为 null） */
  colony: ColonyView | null;
  /** stationProcess 开工的作业（M5 任务 7 追加） */
  stationJob?: StationProcessJobView;
}

/** NPC 空间站行星加工作业（M5 任务 7 追加；到期产品自动放回本站机库） */
export interface StationProcessJobView {
  id: number;
  stationId: number;
  recipeKey: string;
  runs: number;
  /** 设施费（S03，整币） */
  fee: number;
  startedAt: number;
  endsAt: number;
  /** 已交付时刻；进行中为 null */
  deliveredAt: number | null;
}

/** ColonyScan（484）请求：人在该星系（停靠或太空）就能看本星系星球的浓度图 */
export interface ColonyScanRequest {
  planetId: number;
}

export interface ColonyScanView {
  planetId: number;
  planetType: PlanetKind;
  maps: ConcentrationMap[];
}

/** ColonyTransfer（485）请求：发射台与轨道货站之间转运（5 分钟）；quote = true 只返回出口税预览 */
export interface ColonyTransferRequest {
  colonyId: number;
  direction: 'up' | 'down';
  items: Record<string, number>;
  quote?: boolean;
}

export interface ColonyTransferResult {
  /** quote 时为 null */
  transfer: ColonyTransferView | null;
  /** 出口税（整币；down 为 0） */
  exportTax: number;
  exportTaxRate: number;
}

/** OrbitalQuery（486）请求：本人在某颗星球的轨道货站（每人每颗星球一个，工程决定 11） */
export interface OrbitalQueryRequest {
  planetId: number;
}

export interface OrbitalView {
  planetId: number;
  items: { itemId: number; typeKey: string; quantity: number; unitVolume: number }[];
}

/** OrbitalMove（487）请求：舰船在星球 50 km 内和轨道货站互转 */
export interface OrbitalMoveRequest {
  planetId: number;
  direction: 'toShip' | 'toOrbital';
  /** 物品编号 → 数量（缺省 = 整堆） */
  items: { itemId: number; quantity?: number }[];
}

/** ColonyUpdate（242）负载 */
export interface ColonyUpdatePayload {
  colonies?: ColonyView[];
  removed?: number[];
  /** 转运到达 */
  arrived?: { colonyId: number; transferId: number }[];
}
