/**
 * 配置表类型（《数据与协议规格》3.2）。键名与《舰船装配与战斗设计》第 2 章一致。
 * 单位：距离 m、速度 m/s、时间 s、质量 t、跃迁速度 AU/s。
 */

export type DamageType = 'kin' | 'therm' | 'exp' | 'cor';
export type DamageVector = Record<DamageType, number>;

export type ShipClassKey = 'frigate' | 'destroyer' | 'cruiser';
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
  names: Record<string, string>;
}
