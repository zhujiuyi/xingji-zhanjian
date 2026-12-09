/**
 * M6 NPC 经济模拟（经济大类、NPC 物资库、短缺率、商船队、采购合同、经济事件、物价指数）的共享类型
 * （《经济与产业设计》5.6、第 8 章、11.4；M6 计划工程决定 19、拍板 7）。消息负载两端共用，字段只追加不改名。
 * 库存为整数（大类单位）；短缺率、折算系数写小数；价格为整币；时间一律 UTC 毫秒。
 */
import type { FactionKey } from '../config/types';

/**
 * 经济大类的分组（8.1：8 种矿物、4 种冰产物、6 种气云、行星初级品 11 类、中级品 9 类、高级品 5 类、中间材料 6 类、先进材料 4 类、
 * 燃料棒、弹药（小 / 中 / 大）、模块（小 / 中 / 大）、无人机、舰船（按舰级 9 类），另加民生（口粮、医疗包等）。
 * 具体大类 key 和名字在配置 npcEconomy.categories（任务 3），分组只用于界面和校验。
 */
export const ECON_CATEGORY_GROUPS = [
  'mineral',
  'ice',
  'gas',
  'planetaryBasic',
  'planetaryMid',
  'planetaryHigh',
  'intermediate',
  'advanced',
  'fuel',
  'ammo',
  'module',
  'drone',
  'ship',
  'civil',
] as const;
export type EconCategoryGroup = (typeof ECON_CATEGORY_GROUPS)[number];

/** 物资库的所有者：四个 NPC 势力，或万象商会（万象星域，8.1） */
export type DepotOwner = FactionKey | 'wanxiang';

/** 经济事件（工程决定 19：M6 只做补给危机、海盗封锁；另两种依赖资源点和遗迹刷新，保留枚举） */
export type EconomyEventKind = 'supplyCrisis' | 'pirateBlockade' | 'oreBoom' | 'relicSurge';
export const ECONOMY_EVENTS_LATER: readonly EconomyEventKind[] = ['oreBoom', 'relicSurge'];

/** 一个大类在某个物资库的状态 */
export interface DepotCategoryView {
  category: string;
  stock: number;
  target: number;
  /** 短缺率 s = 1 − 库存 ÷ 目标，限制在 −0.5～0.8 */
  shortage: number;
}

/** 物价指数的一个点（11.4 的篮子，每小时记一次；基期 = 100） */
export interface PriceIndexPoint {
  at: number;
  value: number;
}
/** PriceIndexQuery（532）：某星域（缺省全宇宙）近 N 天的物价指数 */
export interface PriceIndexQueryRequest {
  regionId?: number;
  days?: number;
}
export interface PriceIndexQueryResult {
  regionId: number | null;
  points: PriceIndexPoint[];
  /** 篮子：物品 key → 权重 */
  basket: Record<string, number>;
}

/** NPC 采购合同（8.4：军需大类短缺率 > 0.4 时发；价格 = 常态价 × 1.15，按份挂任务板） */
export interface ProcurementContractView {
  id: number;
  owner: DepotOwner;
  regionId: number;
  stationId: number;
  category: string;
  /** 可交付的物品 key（同一大类） */
  typeKeys: string[];
  /** 每份数量（大类单位）与单价（整币 / 大类单位） */
  shareQty: number;
  unitPrice: number;
  sharesTotal: number;
  sharesLeft: number;
  /** 当前角色可交付的份数，计入他人预留和代理人任务的空余名额。 */
  deliverableShares?: number;
  reservedByMe?: boolean;
  tier: number;
  expiresAt: number;
}
/** ProcurementQuery（533）：某星域（缺省所在星域）的采购合同 */
export interface ProcurementQueryRequest {
  regionId?: number;
}
export interface ProcurementQueryResult {
  contracts: ProcurementContractView[];
}

/** 一次经济事件（界面与战略地图标记） */
export interface EconomyEventView {
  id: number;
  kind: EconomyEventKind;
  regionId: number | null;
  /** 海盗封锁的航线（星系编号序列） */
  route?: number[];
  startsAt: number;
  endsAt: number;
}
