/**
 * 配置表类型（《数据与协议规格》3.2）。键名与《舰船装配与战斗设计》第 2 章一致。
 * 单位：距离 m、速度 m/s、时间 s、质量 t、跃迁速度 AU/s。
 */

export type DamageType = 'kin' | 'therm' | 'exp' | 'cor';
export type DamageVector = Record<DamageType, number>;

export type ShipClassKey = 'frigate' | 'destroyer' | 'cruiser';
/** 四大势力，按顺时针顺序（《宇宙结构与社交设计》第 0 章）。 */
export type FactionKey = 'xuanqiong' | 'yaoguang' | 'nomos' | 'oseria';
export const FACTIONS: FactionKey[] = ['xuanqiong', 'yaoguang', 'nomos', 'oseria'];
export const FACTION_NAME: Record<FactionKey, string> = {
  xuanqiong: '玄穹',
  yaoguang: '曜光',
  nomos: '诺摩斯',
  oseria: '奥瑟里亚',
};
export type ModuleSize = 'S' | 'M';
export type SlotType = 'weapon' | 'active' | 'passive';

export interface ShipAttributes {
  shieldHp: number;
  shieldRechargeTime: number;
  armorHp: number;
  structureHp: number;
  energyMax: number;
  energyRegen: number;
  maxSpeed: number;
  mass: number;
  agility: number;
  alignTime: number;
  warpSpeed: number;
  lockRange: number;
  lockTimeBase: number;
  maxLocks: number;
  signature: number;
  cpu: number;
  power: number;
  /** 货舱（m³） */
  cargo: number;
}

/**
 * 修正器（《舰船装配与战斗设计》5.11 的简化版）。
 * attr 取 ShipAttributes 的键，或武器类：`weaponDamage:S`、`weaponDamage:M`、`weaponTracking:S`、`weaponTracking:M`、
 * 或 `hpAll`（三层血量一起）。
 * op：add 直接相加；pct 按百分比（5 = +5%）。perLevel 为真时乘以技能等级。
 */
export interface Modifier {
  attr: string;
  op: 'add' | 'pct';
  value: number;
  perLevel?: boolean;
}

export interface ShipType {
  key: string;
  class: ShipClassKey;
  slots: { weapon: number; active: number; passive: number; rig: number };
  attributes: ShipAttributes;
  bonuses: Modifier[];
  model: string;
  lengthM: number;
  /** 基准价（M1 暂定；M2 起由配方自动算出，《经济与产业设计》第 0 章） */
  basePrice: number;
  /** 绑定角色，不能交易（新手舰「启程」） */
  bound?: boolean;
  /** 按制造地势力的外观模型名 */
  skins?: Partial<Record<FactionKey, string>>;
}

export interface MissileSpec {
  speed: number;
  flightTime: number;
  explosionRadius: number;
  explosionVelocity: number;
}

export type ModuleFamily = 'turret' | 'missile' | 'shieldExtender' | 'armorPlate' | 'afterburner';

export interface ModuleType {
  key: string;
  family: ModuleFamily;
  size: ModuleSize;
  slotType: SlotType;
  cpu: number;
  power: number;
  cycleTime?: number;
  energyCost?: number;
  damage?: DamageVector;
  optimal?: number;
  falloff?: number;
  tracking?: number;
  weaponSig?: number;
  missile?: MissileSpec;
  /** 在线（被动）或激活期间（主动）作用在舰船上的修正器。 */
  modifiers?: Modifier[];
  basePrice: number;
  /** 同类限装 1 个（推进器，《舰船与装备清单》3.1） */
  limitGroup?: 'propulsion';
}

/** 物品类型：由构建工具从舰船和模块派生（M2 起加入原料等）。 */
export interface ItemType {
  key: string;
  category: 'ship' | 'module';
  /** 体积（m³）。舰船为打包体积 */
  volume: number;
  basePrice: number;
  stackable: boolean;
}

export type StationService = 'market' | 'fitting' | 'repair' | 'clone' | 'industry' | 'insurance';

export interface StationType {
  key: string;
  owner: 'faction' | 'wanxiang' | 'independent';
  model: string;
  radius: number;
  services: StationService[];
}

export interface Fitting {
  key: string;
  shipType: string;
  modules: string[];
}

export type CrewGrade = 'recruit' | 'regular' | 'veteran' | 'elite';

export interface NpcType {
  key: string;
  group: 'unflagged';
  fitting: string;
  crewGrade: CrewGrade;
  /** 行为标签：raider 贴身环绕、低血逃跑；tackler 贴近拦截；brawler 普通近战。 */
  behavior: 'raider' | 'tackler' | 'brawler';
  bounty: number;
}

export interface SiteWaveEntry {
  npc: string;
  count: number;
}

export interface SiteTemplate {
  key: string;
  tier: number;
  waves: SiteWaveEntry[][];
}

export interface ConfigPack {
  version: string;
  ships: Record<string, ShipType>;
  modules: Record<string, ModuleType>;
  fittings: Record<string, Fitting>;
  npcs: Record<string, NpcType>;
  sites: Record<string, SiteTemplate>;
  items: Record<string, ItemType>;
  stations: Record<string, StationType>;
  names: Record<string, string>;
  /** 星图版本（星图数据包单独输出，客户端握手时一起比对） */
  mapVersion: string;
}
