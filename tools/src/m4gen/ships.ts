/**
 * M4 任务 4a / 4b 舰船清单（《舰船与装备清单》第 1、2 章；属性取《舰船装配与战斗设计》1.3 表 A、B 区间，暂定）。
 */
import { ROUTES, sig2, sig3, type Faction, type Mod, type Req, type Route } from './common';

export type ShipClass =
  | 'frigate'
  | 'destroyer'
  | 'cruiser'
  | 'battlecruiser'
  | 'battleship'
  | 'carrier'
  | 'dreadnought'
  | 'supercarrier'
  | 'titan'
  | 'industrial'
  | 'mining'
  | 'transport'
  | 'freighter'
  | 'miningCapital'
  | 'capsule';

export interface Attrs {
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
  cargo: number;
  scanStrength: number;
  warpStability: number;
  rigCapacity: number;
  droneBay?: number;
  droneBandwidth?: number;
  hangarSlots?: number;
  deployBay?: number;
  hatchBay?: number;
  uavBay?: number;
  intrusionStrength?: number;
}

/** 生成用的舰船定义。 */
export interface ShipDef {
  key: string;
  name: string;
  class: ShipClass;
  grade: 'std' | 'imp' | 'adv';
  slots: [number, number, number];
  rig: number;
  attributes: Attrs;
  bonuses: Mod[];
  /** 模型基名：通用舰 = `<名>_<势力>` 四套外观；专属舰 = `<名>` */
  modelBase: string;
  generic: boolean;
  lengthM: number;
  price: number;
  noRecipe?: boolean;
  bound?: boolean;
  harvestOnly?: boolean;
  holds?: Record<string, number>;
  requiredSkills?: Req[];
  faction?: Faction;
  route?: Route;
  rankRequired?: number;
  roles?: string[];
  moduleSizes?: string[];
  npcOnly?: boolean;
  mechanics?: string[];
  params?: Record<string, number>;
  upgradeOf?: string;
  weaponDamageType?: 'kin' | 'therm' | 'exp' | 'cor';
  existing?: boolean;
  note?: string;
}

/** 各舰级标准舰体的基准属性（区间中值附近；1.3 表 A、B）。 */
export const CLASS_BASE: Record<ShipClass, Attrs & { lengthM: number }> = {
  frigate: { shieldHp: 520, shieldRechargeTime: 300, armorHp: 480, structureHp: 420, energyMax: 320, energyRegen: 3.2, maxSpeed: 380, mass: 1250, agility: 1, alignTime: 3.5, warpSpeed: 6, lockRange: 38_000, lockTimeBase: 1.3, maxLocks: 4, signature: 40, cpu: 160, power: 60, cargo: 225, scanStrength: 12, warpStability: 0, rigCapacity: 200, droneBay: 0, droneBandwidth: 0, lengthM: 60 },
  destroyer: { shieldHp: 1100, shieldRechargeTime: 400, armorHp: 1100, structureHp: 1000, energyMax: 500, energyRegen: 5, maxSpeed: 260, mass: 2000, agility: 1, alignTime: 4.5, warpSpeed: 6, lockRange: 48_000, lockTimeBase: 2, maxLocks: 5, signature: 75, cpu: 230, power: 100, cargo: 375, scanStrength: 14, warpStability: 0, rigCapacity: 200, lengthM: 110 },
  cruiser: { shieldHp: 3500, shieldRechargeTime: 500, armorHp: 3500, structureHp: 3000, energyMax: 1600, energyRegen: 12.5, maxSpeed: 195, mass: 12_000, agility: 1, alignTime: 7, warpSpeed: 4, lockRange: 65_000, lockTimeBase: 3.5, maxLocks: 6, signature: 135, cpu: 400, power: 950, cargo: 500, scanStrength: 19, warpStability: 0, rigCapacity: 350, lengthM: 250 },
  battlecruiser: { shieldHp: 6500, shieldRechargeTime: 700, armorHp: 6500, structureHp: 6000, energyMax: 3000, energyRegen: 21, maxSpeed: 150, mass: 16_000, agility: 1, alignTime: 9, warpSpeed: 4, lockRange: 80_000, lockTimeBase: 5, maxLocks: 7, signature: 285, cpu: 520, power: 1650, cargo: 750, scanStrength: 23, warpStability: 0, rigCapacity: 350, lengthM: 400 },
  battleship: { shieldHp: 11_000, shieldRechargeTime: 900, armorHp: 11_000, structureHp: 9500, energyMax: 6000, energyRegen: 35, maxSpeed: 110, mass: 100_000, agility: 1, alignTime: 12.5, warpSpeed: 3, lockRange: 97_000, lockTimeBase: 6, maxLocks: 8, signature: 400, cpu: 720, power: 15_000, cargo: 850, scanStrength: 28, warpStability: 0, rigCapacity: 400, lengthM: 750 },
  carrier: { shieldHp: 220_000, shieldRechargeTime: 1800, armorHp: 300_000, structureHp: 250_000, energyMax: 50_000, energyRegen: 200, maxSpeed: 75, mass: 1_000_000, agility: 1, alignTime: 35, warpSpeed: 1.5, lockRange: 175_000, lockTimeBase: 12, maxLocks: 10, signature: 3200, cpu: 900, power: 520_000, cargo: 3500, scanStrength: 50, warpStability: 0, rigCapacity: 400, lengthM: 2200 },
  dreadnought: { shieldHp: 220_000, shieldRechargeTime: 1800, armorHp: 300_000, structureHp: 250_000, energyMax: 50_000, energyRegen: 200, maxSpeed: 75, mass: 1_000_000, agility: 1, alignTime: 35, warpSpeed: 1.5, lockRange: 175_000, lockTimeBase: 12, maxLocks: 10, signature: 3200, cpu: 900, power: 600_000, cargo: 3500, scanStrength: 50, warpStability: 0, rigCapacity: 400, lengthM: 2200 },
  supercarrier: { shieldHp: 1_800_000, shieldRechargeTime: 3600, armorHp: 2_200_000, structureHp: 2_000_000, energyMax: 160_000, energyRegen: 500, maxSpeed: 50, mass: 20_000_000, agility: 1, alignTime: 75, warpSpeed: 1.2, lockRange: 225_000, lockTimeBase: 20, maxLocks: 12, signature: 16_000, cpu: 1350, power: 2_000_000, cargo: 12_000, scanStrength: 75, warpStability: 0, rigCapacity: 400, lengthM: 8000 },
  titan: { shieldHp: 1_800_000, shieldRechargeTime: 3600, armorHp: 2_200_000, structureHp: 2_000_000, energyMax: 160_000, energyRegen: 500, maxSpeed: 50, mass: 20_000_000, agility: 1, alignTime: 75, warpSpeed: 1.2, lockRange: 225_000, lockTimeBase: 20, maxLocks: 12, signature: 16_000, cpu: 1350, power: 2_000_000, cargo: 12_000, scanStrength: 75, warpStability: 0, rigCapacity: 400, lengthM: 9000 },
  // 民用舰：能量池、回充、CPU、能源取同尺寸战舰的 50%（表 B 民用舰行）；锁定 30～60 km、4 s、3 个
  industrial: { shieldHp: 600, shieldRechargeTime: 400, armorHp: 600, structureHp: 1500, energyMax: 600, energyRegen: 5, maxSpeed: 140, mass: 15_000, agility: 1, alignTime: 8, warpSpeed: 3, lockRange: 30_000, lockTimeBase: 4, maxLocks: 3, signature: 100, cpu: 150, power: 350, cargo: 5000, scanStrength: 8, warpStability: 0, rigCapacity: 350, lengthM: 180 },
  mining: { shieldHp: 1500, shieldRechargeTime: 400, armorHp: 1000, structureHp: 2500, energyMax: 600, energyRegen: 5, maxSpeed: 80, mass: 40_000, agility: 1, alignTime: 12, warpSpeed: 3, lockRange: 30_000, lockTimeBase: 4, maxLocks: 3, signature: 200, cpu: 150, power: 350, cargo: 450, scanStrength: 8, warpStability: 0, rigCapacity: 350, lengthM: 250 },
  transport: { shieldHp: 3000, shieldRechargeTime: 500, armorHp: 4000, structureHp: 4000, energyMax: 800, energyRegen: 6.25, maxSpeed: 175, mass: 25_000, agility: 1, alignTime: 7.5, warpSpeed: 4.5, lockRange: 45_000, lockTimeBase: 4, maxLocks: 3, signature: 150, cpu: 190, power: 425, cargo: 2500, scanStrength: 11, warpStability: 0, rigCapacity: 350, lengthM: 220 },
  freighter: { shieldHp: 40_000, shieldRechargeTime: 1200, armorHp: 55_000, structureHp: 100_000, energyMax: 3000, energyRegen: 17.5, maxSpeed: 70, mass: 800_000, agility: 1, alignTime: 47, warpSpeed: 1.5, lockRange: 45_000, lockTimeBase: 4, maxLocks: 3, signature: 2500, cpu: 325, power: 6750, cargo: 600_000, scanStrength: 11, warpStability: 0, rigCapacity: 400, lengthM: 1500 },
  miningCapital: { shieldHp: 150_000, shieldRechargeTime: 1800, armorHp: 200_000, structureHp: 200_000, energyMax: 25_000, energyRegen: 100, maxSpeed: 60, mass: 800_000, agility: 1, alignTime: 40, warpSpeed: 1.5, lockRange: 60_000, lockTimeBase: 4, maxLocks: 3, signature: 2500, cpu: 450, power: 280_000, cargo: 5000, scanStrength: 14, warpStability: 0, rigCapacity: 400, lengthM: 2000 },
  capsule: { shieldHp: 300, shieldRechargeTime: 60, armorHp: 200, structureHp: 100, energyMax: 10, energyRegen: 1, maxSpeed: 1500, mass: 32, agility: 1, alignTime: 1, warpSpeed: 10, lockRange: 1000, lockTimeBase: 1, maxLocks: 1, signature: 25, cpu: 0, power: 0, cargo: 0, scanStrength: 5, warpStability: 0, rigCapacity: 0, lengthM: 5 },
};

/** 无人机舱 / 控制带宽（3.4）：护卫 25 / 25、驱逐 50 / 25、巡洋 100 / 50、战巡 75 / 50、战列 125 / 75。 */
export const DRONE_BAY: Partial<Record<ShipClass, [number, number]>> = { frigate: [25, 25], destroyer: [50, 25], cruiser: [100, 50], battlecruiser: [75, 50], battleship: [125, 75] };

const CLASS_PILOT: Record<ShipClass, string> = {
  frigate: 'frigate_piloting',
  destroyer: 'destroyer_piloting',
  cruiser: 'cruiser_piloting',
  battlecruiser: 'battlecruiser_piloting',
  battleship: 'battleship_piloting',
  carrier: 'capital_piloting',
  dreadnought: 'capital_piloting',
  supercarrier: 'supercapital_piloting',
  titan: 'supercapital_piloting',
  industrial: 'industrial_piloting',
  mining: 'industrial_piloting',
  transport: 'transport_piloting',
  freighter: 'freighter_piloting',
  miningCapital: 'industrial_capital_piloting',
  capsule: '',
};
const CAPITALS: ShipClass[] = ['carrier', 'dreadnought', 'supercarrier', 'titan'];
const isCapital = (c: ShipClass): boolean => CAPITALS.includes(c);
const isSuper = (c: ShipClass): boolean => c === 'supercarrier' || c === 'titan';

const pl = (attr: string, value: number): Mod => ({ attr, op: 'pct', value, perLevel: true });
const pa = (attr: string, value: number): Mod => ({ attr, op: 'add', value, perLevel: true });
const inh = (attr: string, value: number, op: 'pct' | 'add' = 'pct'): Mod => ({ attr, op, value });

/** 按舰级基准生成属性：mult 乘在对应键上，set 直接覆盖。 */
function attrsOf(cls: ShipClass, mult: Partial<Record<keyof Attrs, number>> = {}, set: Partial<Attrs> = {}): Attrs {
  const { lengthM: _l, ...base } = CLASS_BASE[cls];
  void _l;
  const a: Attrs = { ...base };
  const db = DRONE_BAY[cls];
  if (db) {
    a.droneBay = db[0];
    a.droneBandwidth = db[1];
  }
  for (const [k, v] of Object.entries(mult) as [keyof Attrs, number][]) {
    const cur = a[k];
    if (typeof cur === 'number') (a as unknown as Record<string, number>)[k] = cur * v;
  }
  Object.assign(a, set);
  // 取整：血量、质量、锁定距离、CPU、能源取三位有效数字；时间、速度保留一位小数
  for (const k of ['shieldHp', 'armorHp', 'structureHp', 'energyMax', 'mass', 'lockRange', 'signature', 'cpu', 'power', 'cargo'] as const) a[k] = Math.round(sig3(a[k]));
  for (const k of ['maxSpeed', 'alignTime', 'energyRegen', 'scanStrength'] as const) a[k] = Math.round(a[k] * 10) / 10;
  return a;
}

/** 通用舰船 36 种（1.1、1.2 + 逃生舱）。existing = M0～M2 已有（只补字段，不重写数值）。 */
export function genericShips(): ShipDef[] {
  const S: ShipDef[] = [];
  const g = (d: Omit<ShipDef, 'generic' | 'lengthM' | 'modelBase'> & { lengthM?: number; modelBase?: string }): void => {
    S.push({ ...d, generic: true, lengthM: d.lengthM ?? CLASS_BASE[d.class].lengthM, modelBase: d.modelBase ?? d.name });
  };
  const pilot = (cls: ShipClass, lvl = 1, extra: Req[] = []): Req[] => [{ skill: CLASS_PILOT[cls], level: lvl }, ...extra];

  // —— 1.1 战舰 ——
  g({ key: 'shuttle_spear', name: '梭镖', class: 'frigate', grade: 'std', slots: [3, 3, 2], rig: 2, attributes: attrsOf('frigate'), bonuses: [], price: 30_000, existing: true, requiredSkills: pilot('frigate') });
  g({ key: 'qicheng', name: '启程', class: 'frigate', grade: 'std', slots: [2, 2, 2], rig: 2, attributes: attrsOf('frigate'), bonuses: [], price: 10_000, existing: true, bound: true, noRecipe: true, requiredSkills: pilot('frigate') });
  g({
    key: 'gousuo', name: '钩索', class: 'frigate', grade: 'adv', slots: [3, 4, 2], rig: 2,
    attributes: attrsOf('frigate', { maxSpeed: 1.15, alignTime: 0.85, shieldHp: 1.1, armorHp: 1.1, structureHp: 1.1, cpu: 1.1, power: 1.15, signature: 0.85 }),
    bonuses: [pl('warpDisruptRange', 10), pl('alignTime', -5)], roles: ['tackle'], mechanics: ['warpDisrupt'],
    price: 600_000, upgradeOf: 'shuttle_spear', requiredSkills: pilot('frigate', 4, [{ skill: 'interdiction', level: 3 }]),
  });
  g({
    key: 'mizhen', name: '迷针', class: 'frigate', grade: 'adv', slots: [2, 4, 3], rig: 2,
    attributes: attrsOf('frigate', { cpu: 1.25, energyMax: 1.3, energyRegen: 1.3, shieldHp: 1.05, armorHp: 1.05 }, { scanStrength: 16 }),
    bonuses: [pl('ewarStrength', 10), pl('ewarRange', 5)], roles: ['ewar'], mechanics: ['ewar'],
    price: 600_000, upgradeOf: 'shuttle_spear', requiredSkills: pilot('frigate', 4, [{ skill: 'electronic_warfare', level: 3 }]),
  });
  g({
    key: 'anzhu', name: '暗烛', class: 'frigate', grade: 'adv', slots: [2, 4, 2], rig: 2,
    attributes: attrsOf('frigate', { cpu: 1.1, signature: 0.8, lockRange: 1.2 }, { scanStrength: 18 }),
    bonuses: [pl('cloakSpeedPenalty', -10), pl('scanStrength', 10)], roles: ['stealth'], mechanics: ['cloak'],
    price: 600_000, upgradeOf: 'shuttle_spear', requiredSkills: pilot('frigate', 4, [{ skill: 'cloaking', level: 3 }]),
  });
  g({
    key: 'luopan', name: '罗盘', class: 'frigate', grade: 'adv', slots: [2, 4, 3], rig: 2,
    attributes: attrsOf('frigate', { cpu: 1.15, cargo: 1.5 }, { scanStrength: 16 }),
    bonuses: [pl('probeStrength', 7.5), pl('probeScanTime', -5)], roles: ['explorer'], mechanics: ['probes'],
    price: 600_000, upgradeOf: 'shuttle_spear', requiredSkills: pilot('frigate', 4, [{ skill: 'astrometrics', level: 3 }]),
    note: '满级探测强度 +37.5%（《成长、探索与 PvE 设计》3.2 探索舰范围内）',
  });
  g({ key: 'axe_halberd', name: '斧钺', class: 'destroyer', grade: 'std', slots: [6, 2, 2], rig: 2, attributes: attrsOf('destroyer'), bonuses: [], price: 100_000, existing: true, requiredSkills: pilot('destroyer') });
  g({
    key: 'luowang', name: '罗网', class: 'destroyer', grade: 'adv', slots: [5, 3, 2], rig: 2,
    attributes: attrsOf('destroyer', { maxSpeed: 1.1, shieldHp: 1.1, armorHp: 1.1, structureHp: 1.1, cpu: 1.1, power: 1.1 }),
    bonuses: [pl('bubbleRadius', 5), pl('maxSpeed', 5)], roles: ['interdictor', 'tackle'], mechanics: ['warpDisrupt'],
    price: 2_000_000, upgradeOf: 'axe_halberd', requiredSkills: pilot('destroyer', 4, [{ skill: 'interdiction', level: 3 }]), note: '可装抑制场发射器',
  });
  g({
    key: 'haojiao', name: '号角', class: 'destroyer', grade: 'adv', slots: [5, 3, 3], rig: 2,
    attributes: attrsOf('destroyer', { shieldHp: 1.15, armorHp: 1.15, structureHp: 1.1, cpu: 1.2, power: 1.15, energyMax: 1.2 }),
    bonuses: [pl('commandLinkEffect', 5), pl('commandLinkCost', -10)], roles: ['command'], mechanics: ['commandLink'],
    price: 2_000_000, upgradeOf: 'axe_halberd', requiredSkills: pilot('destroyer', 4, [{ skill: 'fleet_coordination', level: 3 }]), note: '小型指挥舰',
  });
  g({ key: 'long_ji', name: '长戟', class: 'cruiser', grade: 'std', slots: [4, 4, 4], rig: 3, attributes: attrsOf('cruiser'), bonuses: [], price: 800_000, existing: true, requiredSkills: pilot('cruiser') });
  g({
    key: 'huichun', name: '回春', class: 'cruiser', grade: 'adv', slots: [4, 4, 4], rig: 3,
    attributes: attrsOf('cruiser', { energyMax: 1.4, energyRegen: 1.5, cpu: 1.1, power: 1.15, shieldHp: 1.1, armorHp: 1.1 }),
    bonuses: [pl('remoteRepairAmount', 10), pl('remoteRepairCost', -10)], roles: ['logistics'], mechanics: ['remoteRepair'],
    price: 16_000_000, upgradeOf: 'long_ji', requiredSkills: pilot('cruiser', 4, [{ skill: 'remote_repair', level: 3 }]),
  });
  g({
    key: 'biri', name: '蔽日', class: 'cruiser', grade: 'adv', slots: [4, 5, 3], rig: 3,
    attributes: attrsOf('cruiser', { cpu: 1.25, energyMax: 1.3, energyRegen: 1.3 }, { scanStrength: 25 }),
    bonuses: [pl('ewarStrength', 10), pl('ewarRange', 10)], roles: ['ewar'], mechanics: ['ewar'],
    price: 16_000_000, upgradeOf: 'long_ji', requiredSkills: pilot('cruiser', 4, [{ skill: 'electronic_warfare', level: 3 }]),
  });
  g({
    key: 'suolian', name: '锁链', class: 'cruiser', grade: 'adv', slots: [4, 5, 3], rig: 3,
    attributes: attrsOf('cruiser', { shieldHp: 1.15, armorHp: 1.15, structureHp: 1.1, cpu: 1.1, power: 1.1 }),
    bonuses: [pl('warpDisruptRange', 10), pl('hpAll', 4)], roles: ['interdictor', 'tackle'], mechanics: ['warpDisrupt'],
    price: 16_000_000, upgradeOf: 'long_ji', requiredSkills: pilot('cruiser', 4, [{ skill: 'interdiction', level: 3 }]), note: '可装抑制场发射器',
  });
  g({
    key: 'wuying', name: '无影', class: 'cruiser', grade: 'adv', slots: [3, 5, 3], rig: 3,
    attributes: attrsOf('cruiser', { signature: 0.8, cpu: 1.1, lockRange: 1.15 }, { scanStrength: 26 }),
    bonuses: [pl('cloakSpeedPenalty', -10), pl('probeStrength', 5)], roles: ['stealth', 'explorer'], mechanics: ['cloak', 'probes'],
    price: 16_000_000, upgradeOf: 'long_ji', requiredSkills: pilot('cruiser', 4, [{ skill: 'cloaking', level: 3 }]),
  });
  g({
    key: 'chongche', name: '冲车', class: 'cruiser', grade: 'adv', slots: [5, 4, 4], rig: 3,
    attributes: attrsOf('cruiser', { shieldHp: 1.2, armorHp: 1.2, structureHp: 1.15, cpu: 1.1, power: 1.25, signature: 0.9 }),
    bonuses: [pl('weaponDamage:M', 7.5), pl('resistAll', 3)], roles: [], mechanics: ['resist'],
    price: 16_000_000, upgradeOf: 'long_ji', requiredSkills: pilot('cruiser', 4, [{ skill: 'medium_weapons', level: 4 }]),
  });
  g({
    key: 'junu', name: '巨弩', class: 'battlecruiser', grade: 'std', slots: [6, 4, 4], rig: 3,
    attributes: attrsOf('battlecruiser', {}, { power: 11_500 }),
    bonuses: [pl('weaponDamage:L', 5), pl('shieldHp', 3), pl('armorHp', 3)], moduleSizes: ['L'], roles: [],
    price: 4_000_000, requiredSkills: pilot('battlecruiser', 1, [{ skill: 'large_weapons', level: 1 }]),
    note: '可装大型武器（用战列级火力换装甲）；能源按大型武器配到 11,500（超出战巡区间，为装得下 6 门大型武器）',
  });
  g({
    key: 'shuaiqi', name: '帅旗', class: 'battlecruiser', grade: 'adv', slots: [5, 5, 4], rig: 3,
    attributes: attrsOf('battlecruiser', { shieldHp: 1.15, armorHp: 1.15, structureHp: 1.1, cpu: 1.15, power: 1.1, energyMax: 1.2, energyRegen: 1.2 }),
    bonuses: [pl('commandLinkEffect', 10)], roles: ['command'], mechanics: ['commandLink'],
    price: 80_000_000, upgradeOf: 'junu', requiredSkills: pilot('battlecruiser', 4, [{ skill: 'fleet_coordination', level: 3 }]), note: '指挥链路效果满级 +50%',
  });
  g({
    key: 'dizhu', name: '砥柱', class: 'battleship', grade: 'std', slots: [7, 5, 6], rig: 3,
    attributes: attrsOf('battleship'), bonuses: [pl('weaponDamage:L', 5), pl('hpAll', 4)], roles: [],
    price: 12_000_000, requiredSkills: pilot('battleship'),
  });
  const capRoles = (extra: string[]): string[] => ['capital', ...extra];
  g({
    key: 'louchuan', name: '楼船', class: 'carrier', grade: 'std', slots: [4, 6, 6], rig: 3,
    attributes: attrsOf('carrier', {}, { hangarSlots: 6 }), bonuses: [pl('fighterDamage', 5), pl('fighterHp', 5)],
    roles: capRoles(['carrier']), mechanics: ['fighters', 'jumpDrive'], holds: { fuel: 10_000 },
    price: 150_000_000, requiredSkills: pilot('carrier', 1, [{ skill: 'fighters', level: 1 }]), note: '机库 6 个中队；不能过星门，靠跳跃引擎',
  });
  g({
    key: 'pili', name: '霹雳', class: 'dreadnought', grade: 'std', slots: [4, 5, 7], rig: 3,
    attributes: attrsOf('dreadnought'), bonuses: [pl('siegeDamage', 5), pa('siegeToggleTime', -2)],
    roles: capRoles(['siege']), mechanics: ['siege', 'jumpDrive'], holds: { fuel: 10_000 }, weaponDamageType: 'kin',
    params: { siegeToggleS: 30 },
    price: 150_000_000, requiredSkills: pilot('dreadnought', 1, [{ skill: 'siege_operations', level: 1 }]), note: '攻城主炮；炮击姿态展开、收起各 30 s（《舰船与装备清单》3.4）',
  });
  g({
    key: 'jukun', name: '巨鲲', class: 'supercarrier', grade: 'std', slots: [5, 7, 7], rig: 3,
    attributes: attrsOf('supercarrier', {}, { hangarSlots: 12 }), bonuses: [pl('fighterDamage', 5), pl('hpAll', 4)],
    roles: capRoles(['supercapital', 'carrier']), moduleSizes: ['XXL'], mechanics: ['fighters', 'jumpDrive', 'supercapitalOwnership'], holds: { fuel: 30_000 },
    price: 1_500_000_000, requiredSkills: pilot('supercarrier', 1, [{ skill: 'fighters', level: 4 }]), note: '机库 12 个中队；建造和持有需公爵（4.1.1）',
  });
  g({
    key: 'kaitian', name: '开天', class: 'titan', grade: 'std', slots: [6, 6, 8], rig: 3,
    attributes: attrsOf('titan'), bonuses: [pl('superweaponCooldown', -4), pl('hpAll', 4)],
    roles: capRoles(['supercapital', 'titan']), moduleSizes: ['XXL'], mechanics: ['superweapon', 'jumpDrive', 'supercapitalOwnership'], holds: { fuel: 30_000 }, weaponDamageType: 'kin',
    price: 1_500_000_000, requiredSkills: pilot('titan', 1, [{ skill: 'superweapon_operations', level: 1 }]), note: '超级主炮；建造和持有需公爵（4.1.1）',
  });

  // —— 1.2 民用舰 ——
  g({ key: 'mining_ant', name: '掘蚁', class: 'frigate', grade: 'std', slots: [2, 2, 2], rig: 2, attributes: attrsOf('frigate'), bonuses: [], price: 50_000, existing: true, harvestOnly: true, requiredSkills: [{ skill: 'industrial_piloting', level: 1 }] });
  g({
    key: 'shiwu', name: '拾雾', class: 'frigate', grade: 'imp', slots: [3, 2, 2], rig: 2, harvestOnly: true,
    attributes: attrsOf('frigate', {}, { shieldHp: 450, armorHp: 400, structureHp: 400, energyMax: 160, energyRegen: 1.6, maxSpeed: 320, mass: 1100, alignTime: 3.2, lockRange: 30_000, lockTimeBase: 4, maxLocks: 3, signature: 35, cpu: 80, power: 30, cargo: 200, scanStrength: 8 }),
    bonuses: [pl('harvestCycle', -3), inh('harvestCycle', -25)], holds: { gas: 8000 }, mechanics: ['harvestKind', 'harvestCycle'],
    price: 2_000_000, upgradeOf: 'mining_ant', requiredSkills: [{ skill: 'industrial_piloting', level: 4 }, { skill: 'gas_harvesting', level: 1 }],
    note: '采气护卫舰：固有循环 −25%，气舱 8,000 m³',
  });
  g({
    key: 'shihuang', name: '拾荒', class: 'destroyer', grade: 'std', slots: [4, 2, 3], rig: 2, harvestOnly: true,
    attributes: attrsOf('destroyer', {}, { shieldHp: 900, armorHp: 900, structureHp: 900, energyMax: 250, energyRegen: 2.5, maxSpeed: 230, lockRange: 40_000, lockTimeBase: 4, maxLocks: 4, cpu: 110, power: 45, cargo: 1500, scanStrength: 9 }),
    bonuses: [pa('salvageChance', 2)], mechanics: ['salvage', 'tractor'], params: { tractorRangeM: 20_000 },
    price: 300_000, requiredSkills: [{ skill: 'industrial_piloting', level: 1 }, { skill: 'salvaging', level: 1 }],
    note: '打捞驱逐舰：武器槽只装打捞器、牵引光束；自带牵引光束（20 km）',
  });
  g({ key: 'pack_beast', name: '驮兽', class: 'industrial', grade: 'std', slots: [1, 3, 4], rig: 3, attributes: attrsOf('industrial'), bonuses: [], price: 400_000, existing: true, requiredSkills: [{ skill: 'industrial_piloting', level: 1 }] });
  g({ key: 'deep_plow', name: '深犁', class: 'mining', grade: 'std', slots: [3, 3, 3], rig: 3, attributes: attrsOf('mining'), bonuses: [], price: 2_500_000, existing: true, harvestOnly: true, requiredSkills: [{ skill: 'industrial_piloting', level: 1 }] });
  g({
    key: 'yanxi', name: '岩犀', class: 'mining', grade: 'imp', slots: [3, 3, 4], rig: 3, harvestOnly: true,
    attributes: attrsOf('mining', { shieldHp: 1.8, armorHp: 1.8, structureHp: 1.4, mass: 1.25, cpu: 1.2, power: 1.2 }),
    bonuses: [pl('harvestYield', 5), pl('resistAll', 3), inh('harvestYield', 200)], holds: { ore: 30_000 }, mechanics: ['resist'],
    price: 30_000_000, upgradeOf: 'deep_plow', requiredSkills: [{ skill: 'industrial_piloting', level: 4 }, { skill: 'mining', level: 4 }],
    note: '重型采矿舰：固有产量 +200%，矿舱 30,000 m³',
  });
  g({
    key: 'zaobing', name: '凿冰', class: 'mining', grade: 'std', slots: [1, 3, 3], rig: 3, harvestOnly: true,
    attributes: attrsOf('mining'), bonuses: [pl('harvestCycle', -3), inh('harvestCycle', -25)], holds: { ice: 20_000 }, mechanics: ['harvestKind', 'harvestCycle'],
    price: 3_000_000, requiredSkills: [{ skill: 'industrial_piloting', level: 1 }, { skill: 'ice_harvesting', level: 1 }],
    note: '采冰驳船：固有采冰循环 −25%，冰舱 20,000 m³',
  });
  g({
    key: 'bingxi', name: '冰犀', class: 'mining', grade: 'imp', slots: [2, 3, 4], rig: 3, harvestOnly: true,
    attributes: attrsOf('mining', { shieldHp: 1.8, armorHp: 1.8, structureHp: 1.4, mass: 1.25, cpu: 1.2, power: 1.2 }),
    bonuses: [pl('harvestCycle', -3), pl('resistAll', 3), inh('harvestCycle', -25)], holds: { ice: 25_000 }, mechanics: ['harvestKind', 'harvestCycle', 'resist'],
    price: 35_000_000, upgradeOf: 'zaobing', requiredSkills: [{ skill: 'industrial_piloting', level: 4 }, { skill: 'ice_harvesting', level: 3 }],
    note: '改进型采冰舰：冰舱规格没写，取 25,000 m³',
  });
  g({
    key: 'yedu', name: '夜渡', class: 'transport', grade: 'imp', slots: [0, 3, 4], rig: 3,
    attributes: attrsOf('transport', {}, { shieldHp: 2000, armorHp: 3000, structureHp: 3000, maxSpeed: 200, mass: 20_000, alignTime: 6, signature: 120, cargo: 2500 }),
    bonuses: [pl('alignTime', -5)], roles: ['stealth', 'transport'], mechanics: ['cloak', 'cloakWarp'], params: { cloakWarp: 1 },
    price: 15_000_000, upgradeOf: 'pack_beast', requiredSkills: [{ skill: 'transport_piloting', level: 1 }, { skill: 'cloaking', level: 1 }],
    note: '隐身运输舰：可在隐身状态下跃迁，货舱 2,500 m³',
  });
  g({
    key: 'tieduo', name: '铁驮', class: 'transport', grade: 'imp', slots: [0, 3, 5], rig: 3,
    attributes: attrsOf('transport', {}, { shieldHp: 4000, armorHp: 5000, structureHp: 5000, maxSpeed: 150, mass: 30_000, alignTime: 9, signature: 180, cargo: 40_000, warpStability: 2 }),
    bonuses: [pl('hpAll', 5)], roles: ['transport'], mechanics: ['warpDisrupt'],
    price: 25_000_000, upgradeOf: 'pack_beast', requiredSkills: [{ skill: 'transport_piloting', level: 1 }],
    note: '重装运输舰：固有跃迁稳定度 +2（抗拦截），货舱 40,000 m³',
  });
  g({
    key: 'jubo', name: '巨舶', class: 'freighter', grade: 'std', slots: [0, 0, 4], rig: 3,
    attributes: attrsOf('freighter'), bonuses: [pl('cargo', 5)], roles: [],
    price: 120_000_000, requiredSkills: [{ skill: 'freighter_piloting', level: 1 }], note: '货舱 600,000 m³；不能装武器，只能走星门',
  });
  g({
    key: 'yuandu', name: '远渡', class: 'freighter', grade: 'adv', slots: [0, 0, 4], rig: 3,
    attributes: attrsOf('freighter', {}, { cargo: 300_000, shieldHp: 50_000, armorHp: 65_000 }), bonuses: [pl('jumpFuel', -5)],
    roles: ['jump'], mechanics: ['jumpDrive'], holds: { fuel: 20_000 }, params: { jumpRangeLy: 6, jumpFuelPerLy: 800, jumpMassFactor: 3 },
    price: 800_000_000, upgradeOf: 'jubo', requiredSkills: [{ skill: 'freighter_piloting', level: 1 }, { skill: 'jump_navigation', level: 1 }],
    note: '跳跃货舰：跳跃引擎是舰体固有，不占槽位；货舱 300,000 m³',
  });
  g({
    key: 'kuangcheng', name: '矿城', class: 'miningCapital', grade: 'std', slots: [0, 5, 6], rig: 3,
    attributes: attrsOf('miningCapital'), bonuses: [pa('fleetHarvestBonus', 2), inh('fleetHarvestBonus', 20, 'add')],
    roles: ['capital'], holds: { transfer: 150_000, fuel: 10_000 }, mechanics: ['fleetHarvestBonus', 'jumpDrive'],
    price: 150_000_000, requiredSkills: [{ skill: 'industrial_capital_piloting', level: 1 }],
    note: '矿业母舰：同星系编队成员采集产量 +20%；中转舱 150,000 m³',
  });
  // 逃生舱（8.2）：舰船被毁后自动弹出；不能制造、不能交易
  g({
    key: 'escape_pod', name: '逃生舱', class: 'capsule', grade: 'std', slots: [0, 0, 0], rig: 0, attributes: attrsOf('capsule'), bonuses: [],
    price: 1000, noRecipe: true, bound: true, lengthM: 5, mechanics: ['escapePod'], note: '舰船被毁后自动弹出（《舰船装配与战斗设计》8.2）；不能制造、不能交易',
  });
  return S;
}

// ———————————————— 专属舰（第 2 章） ————————————————

const CLASS_ORDER = ['frigate', 'destroyer', 'cruiser', 'battlecruiser', 'battleship', 'capital', 'super'] as const;
type Tier = (typeof CLASS_ORDER)[number];
/** 发放蓝图的爵位级（势力 3.4）：公民 1 护卫驱逐、男爵 3 巡洋、子爵 4 战巡战列、侯爵 6 旗舰级、公爵 7 超级旗舰。 */
const RANK: Record<Tier, number> = { frigate: 1, destroyer: 1, cruiser: 3, battlecruiser: 4, battleship: 4, capital: 6, super: 7 };
/** 路线技能等级（《技能与配方全表》驾驶要求对照）：护卫、驱逐 1，巡洋到战列 3，旗舰级以上 5。 */
const ROUTE_LVL: Record<Tier, number> = { frigate: 1, destroyer: 1, cruiser: 3, battlecruiser: 3, battleship: 3, capital: 5, super: 5 };
/** 专属舰造价 = 同级通用舰 × 1.5（《经济与产业设计》4.8）。 */
const EXCL_PRICE: Record<Tier, number> = { frigate: 45_000, destroyer: 150_000, cruiser: 1_200_000, battlecruiser: 6_000_000, battleship: 18_000_000, capital: 225_000_000, super: 2_250_000_000 };

interface RouteShipRow {
  key: string;
  name: string;
  tier: Tier;
  /** 旗舰级、超级旗舰：carrier / dreadnought 或 supercarrier / titan */
  cls?: ShipClass;
  role: string;
  slots: [number, number, number];
  /** 与默认不同之处 */
  bonuses?: Mod[];
  attrs?: Partial<Record<keyof Attrs, number>>;
  set?: Partial<Attrs>;
  params?: Record<string, number>;
  roles?: string[];
  mechanics?: string[];
  weaponDamageType?: 'kin' | 'therm' | 'exp' | 'cor';
  model?: string;
  note?: string;
}

/** 路线默认（4.2）：两条舰体加成、属性修正、固有机制。 */
const ROUTE_DEFAULT: Record<Route, { bonuses: Mod[]; attrs: Partial<Record<keyof Attrs, number>>; mechanics: string[]; params?: Record<string, number> }> = {
  tiebi: { bonuses: [pl('weaponDamageType:kin', 5), pl('armorHp', 4)], attrs: { maxSpeed: 0.85, alignTime: 1.2, armorHp: 1.25, shieldHp: 0.95 }, mechanics: ['compoundArmor'], params: { armorResistExp: 15, armorResistCor: 15 } },
  yinglei: { bonuses: [pl('deployTime', -8), pl('deployHp', 5)], attrs: { armorHp: 1.1, shieldHp: 1.1 }, mechanics: ['deploy'] },
  huidun: { bonuses: [pl('shieldHp', 5), pl('energyWeaponCost', -8)], attrs: { shieldHp: 1.3, armorHp: 0.95, energyMax: 1.15, energyRegen: 1.15 }, mechanics: ['prismShield'], params: { prismStepPct: 2, prismMaxPct: 20 } },
  xiangwei: { bonuses: [pl('maxSpeed', 5), pl('phaseCooldown', -5)], attrs: { shieldHp: 0.74, armorHp: 0.74, structureHp: 0.74, maxSpeed: 1.1 }, mechanics: ['phaseShift'] },
  huoti: { bonuses: [pl('weaponDamageType:cor', 5), pl('regenRate', 5)], attrs: { shieldHp: 0.52, armorHp: 1.25, structureHp: 1.2 }, mechanics: ['regen', 'traumaSuppression', 'xenoTissue'], params: { regenArmorPctPerS: 0.4, regenHullPctPerS: 0.2, traumaThresholdPct: 8, traumaPauseS: 6, intrusionTimeMult: 2 } },
  chongqun: { bonuses: [pl('subcraftDamage', 5), pl('hatchInterval', -5)], attrs: { shieldHp: 1.05, armorHp: 1.05 }, mechanics: ['subcraft'], params: { subcraftBiomass: 20, subcraftLinkRangeKm: 60 } },
  qianwang: { bonuses: [pl('ewarStrength', 10), pl('intrusionStrength', 5)], attrs: { shieldHp: 0.78, armorHp: 0.78, structureHp: 0.78, cpu: 1.15, energyMax: 1.2 }, mechanics: ['ewar', 'intrusion'] },
  zhixie: { bonuses: [pl('missileFlightTime', 10), pl('missileDamage', 5)], attrs: { shieldHp: 0.78, armorHp: 0.78, structureHp: 0.78 }, mechanics: ['homologousProtocol'], params: { intrusionTimeMult: 2 } },
};

/** 八条路线 × 7 艘（2.1～2.4）。 */
const ROUTE_SHIPS: Record<Route, RouteShipRow[]> = {
  tiebi: [
    { key: 'shuzu', name: '戍卒', tier: 'frigate', role: '前线小船', slots: [3, 3, 3] },
    { key: 'pozhen', name: '破阵', tier: 'destroyer', role: '反小船火力平台', slots: [6, 2, 3], bonuses: [pl('weaponDamageType:kin', 5), pl('weaponTracking:S', 5)] },
    { key: 'zhenyue', name: '镇岳', tier: 'cruiser', role: '重装主力', slots: [4, 4, 5] },
    { key: 'tingjun', name: '霆钧', tier: 'battlecruiser', role: '突击炮舰', slots: [6, 4, 5] },
    { key: 'xuanjia', name: '玄甲', tier: 'battleship', role: '阵地主力', slots: [8, 4, 7], params: { anchorToggleSPerLevel: -1 }, mechanics: ['anchor'] },
    { key: 'zhenguo', name: '镇国', tier: 'capital', cls: 'dreadnought', role: '无畏舰', slots: [4, 5, 7], weaponDamageType: 'kin', params: { siegeArmorResist: 10, siegeToggleS: 30 } },
    { key: 'qingtian', name: '擎天', tier: 'super', cls: 'titan', role: '超级无畏', slots: [6, 6, 8], weaponDamageType: 'kin' },
  ],
  yinglei: [
    { key: 'chilei', name: '斥垒', tier: 'frigate', role: '工程侦察', slots: [2, 4, 2], bonuses: [pl('remoteArmorAmount', 10), pl('alignTime', -5)], mechanics: ['remoteRepair'], note: '没有部署舱' },
    { key: 'yingmen', name: '营门', tier: 'destroyer', role: '轻型筑垒', slots: [5, 3, 2], set: { deployBay: 2000 }, params: { deployMax: 1 } },
    { key: 'jianbi', name: '坚壁', tier: 'cruiser', role: '主力筑垒', slots: [3, 5, 4], set: { deployBay: 5000 }, params: { deployMax: 2 } },
    { key: 'fengtai', name: '烽台', tier: 'battlecruiser', role: '前线炮兵', slots: [5, 4, 5], set: { deployBay: 8000 }, params: { deployMax: 3 } },
    { key: 'jintang', name: '金汤', tier: 'battleship', role: '移动要塞', slots: [6, 6, 6], set: { deployBay: 15_000 }, params: { deployMax: 4 } },
    { key: 'xingying', name: '行营', tier: 'capital', cls: 'carrier', role: '航母（船坞舰）', slots: [3, 6, 6], set: { deployBay: 60_000, hangarSlots: 4 }, params: { deployMax: 8 }, roles: ['dock'], mechanics: ['fighters', 'forwardDock'], note: '可展开前线船坞；机库 4 个中队' },
    { key: 'dique', name: '帝阙', tier: 'super', cls: 'supercarrier', role: '超级航母', slots: [4, 7, 7], set: { deployBay: 120_000, hangarSlots: 8 }, params: { deployMax: 12 }, roles: ['dock'], mechanics: ['fighters', 'forwardDock'], note: '【补充】部署舱 120,000 m³，同时 12 个部署件；机库 8 个中队' },
  ],
  huidun: [
    { key: 'weiguang', name: '微光', tier: 'frigate', role: '光炮快船', slots: [3, 3, 2] },
    { key: 'liuying', name: '流萤', tier: 'destroyer', role: '反小船', slots: [6, 3, 2] },
    { key: 'zhaobi', name: '照壁', tier: 'cruiser', role: '护盾主力', slots: [4, 5, 3] },
    { key: 'chenhui', name: '晨辉', tier: 'battlecruiser', role: '远程突击', slots: [6, 5, 4] },
    { key: 'yaori', name: '曜日', tier: 'battleship', role: '远程主力', slots: [7, 6, 5] },
    { key: 'tianguang', name: '天光', tier: 'capital', cls: 'dreadnought', role: '无畏舰', slots: [4, 6, 6], weaponDamageType: 'therm', params: { siegeToggleS: 30 } },
    { key: 'yongzhou', name: '永昼', tier: 'super', cls: 'titan', role: '超级无畏', slots: [5, 7, 7], weaponDamageType: 'therm' },
  ],
  xiangwei: [
    { key: 'jiying', name: '霁影', tier: 'frigate', role: '瞬移刺客', slots: [3, 4, 2] },
    { key: 'luehong', name: '掠虹', tier: 'destroyer', role: '瞬移游击', slots: [5, 3, 2] },
    { key: 'chengxin', name: '澄心', tier: 'cruiser', role: '贴身突击', slots: [4, 5, 3] },
    { key: 'zhuguang', name: '逐光', tier: 'battlecruiser', role: '突击主力', slots: [6, 5, 4] },
    { key: 'jinghu', name: '镜湖', tier: 'battleship', role: '机动主力', slots: [7, 6, 5] },
    { key: 'jiyue', name: '霁月', tier: 'capital', cls: 'carrier', role: '航母', slots: [4, 6, 6], bonuses: [pl('maxSpeed', 5), pl('fighterDamage', 5)], set: { hangarSlots: 6 }, params: { innatePhaseEvadeCooldownS: 120 }, mechanics: ['fighters'], note: '固有相位规避（冷却 120 s）；机库 6 个中队' },
    { key: 'haokong', name: '皓空', tier: 'super', cls: 'supercarrier', role: '超级航母', slots: [5, 7, 7], bonuses: [pl('maxSpeed', 5), pl('fighterDamage', 5)], set: { hangarSlots: 12 }, params: { innatePhaseEvadeCooldownS: 120 }, mechanics: ['fighters'], note: '固有相位规避（冷却 120 s）；机库 12 个中队' },
  ],
  huoti: [
    { key: 'fulei', name: '芙蕾', tier: 'frigate', role: '贴身腐蚀', slots: [3, 3, 3] },
    { key: 'keluo', name: '珂洛', tier: 'destroyer', role: '反小船', slots: [6, 2, 3] },
    { key: 'daiweina', name: '黛薇娜', tier: 'cruiser', role: '再生主力', slots: [4, 4, 5] },
    { key: 'linenta', name: '琳恩塔', tier: 'battlecruiser', role: '消耗战', slots: [6, 4, 5] },
    { key: 'weilaxi', name: '葳拉希', tier: 'battleship', role: '主力', slots: [7, 5, 7] },
    { key: 'suoermo', name: '索尔莫', tier: 'capital', cls: 'dreadnought', role: '无畏舰', slots: [4, 5, 7], weaponDamageType: 'cor', params: { siegeToggleS: 30 }, note: '攻城主炮改为巨型棘刺炮，腐蚀伤害' },
    { key: 'yasitina', name: '雅丝蒂娜', tier: 'super', cls: 'titan', role: '超级无畏', slots: [6, 6, 8], weaponDamageType: 'cor' },
  ],
  chongqun: [
    { key: 'nila', name: '妮拉', tier: 'frigate', role: '小型母舰', slots: [2, 3, 2], set: { hatchBay: 2 }, params: { hatchIntervalS: 10 } },
    { key: 'dixi', name: '蒂希', tier: 'destroyer', role: '骚扰母舰', slots: [5, 3, 2], set: { hatchBay: 4 }, params: { hatchIntervalS: 10 } },
    { key: 'qianliya', name: '茜莉亚', tier: 'cruiser', role: '主力母舰', slots: [3, 4, 4], set: { hatchBay: 8 }, params: { hatchIntervalS: 6 } },
    { key: 'ruiluoen', name: '瑞洛恩', tier: 'battlecruiser', role: '重型母舰', slots: [5, 4, 4], set: { hatchBay: 12 }, params: { hatchIntervalS: 5 } },
    { key: 'kemona', name: '珂莫娜', tier: 'battleship', role: '巢舰', slots: [6, 5, 6], set: { hatchBay: 20 }, params: { hatchIntervalS: 4 } },
    { key: 'daixiya', name: '黛希亚', tier: 'capital', cls: 'carrier', role: '航母（母巢舰）', slots: [3, 6, 6], set: { hatchBay: 60 }, params: { hatchIntervalS: 2 }, note: '没有舰载机机库，用子舰代替' },
    { key: 'futiya', name: '芙缇娅', tier: 'super', cls: 'supercarrier', role: '超级航母', slots: [4, 7, 7], set: { hatchBay: 150 }, params: { hatchIntervalS: 1 } },
  ],
  qianwang: [
    { key: 'ns_01', name: 'NS-01「静针」', tier: 'frigate', role: '隐身侦察、干扰', slots: [2, 4, 2], set: { intrusionStrength: 10 }, model: 'NS-01' },
    { key: 'ns_02', name: 'NS-02「蛛丝」', tier: 'destroyer', role: '区域干扰', slots: [5, 3, 2], set: { intrusionStrength: 12 }, model: 'NS-02' },
    { key: 'ns_03', name: 'NS-03「暗格」', tier: 'cruiser', role: '主力入侵舰', slots: [3, 5, 3], set: { intrusionStrength: 20 }, model: 'NS-03' },
    { key: 'ns_05', name: 'NS-05「蔽星」', tier: 'battlecruiser', role: '重型干扰', slots: [5, 5, 4], set: { intrusionStrength: 24 }, model: 'NS-05' },
    { key: 'ns_07', name: 'NS-07「冥网」', tier: 'battleship', role: '主力', slots: [6, 6, 5], set: { intrusionStrength: 30 }, model: 'NS-07' },
    { key: 'ns_10', name: 'NS-10「蚀界」', tier: 'capital', cls: 'dreadnought', role: '无畏舰', slots: [4, 6, 6], set: { intrusionStrength: 60 }, weaponDamageType: 'exp', params: { siegeToggleS: 30 }, model: 'NS-10' },
    { key: 'ns_20', name: 'NS-20「归寂」', tier: 'super', cls: 'titan', role: '超级无畏', slots: [5, 7, 7], set: { intrusionStrength: 90 }, weaponDamageType: 'exp', model: 'NS-20' },
  ],
  zhixie: [
    { key: 'na_01', name: 'NA-01「游弋」', tier: 'frigate', role: '导弹护卫', slots: [3, 3, 2], model: 'NA-01', note: '不是控制舰' },
    { key: 'na_02', name: 'NA-02「蜂鸣」', tier: 'destroyer', role: '导弹驱逐', slots: [6, 2, 2], model: 'NA-02', note: '不是控制舰' },
    { key: 'na_03', name: 'NA-03「阵列」', tier: 'cruiser', role: '控制舰', slots: [4, 4, 3], set: { uavBay: 2 }, roles: ['uavControl'], mechanics: ['uav', 'distributedSensing'], model: 'NA-03' },
    { key: 'na_05', name: 'NA-05「回响」', tier: 'battlecruiser', role: '控制舰', slots: [6, 4, 4], set: { uavBay: 3 }, roles: ['uavControl'], mechanics: ['uav', 'distributedSensing'], model: 'NA-05' },
    { key: 'na_07', name: 'NA-07「穹棱」', tier: 'battleship', role: '远程主力', slots: [7, 5, 5], set: { uavBay: 4 }, roles: ['uavControl'], mechanics: ['uav', 'distributedSensing'], model: 'NA-07' },
    { key: 'na_10', name: 'NA-10「母机」', tier: 'capital', cls: 'carrier', role: '航母', slots: [4, 6, 6], set: { uavBay: 10, hangarSlots: 6 }, roles: ['uavControl'], mechanics: ['uav', 'distributedSensing', 'fighters'], model: 'NA-10' },
    { key: 'na_20', name: 'NA-20「天阵」', tier: 'super', cls: 'supercarrier', role: '超级航母', slots: [5, 7, 7], set: { uavBay: 20, hangarSlots: 12 }, roles: ['uavControl'], mechanics: ['uav', 'distributedSensing', 'fighters'], model: 'NA-20' },
  ],
};

const TIER_CLASS: Record<Tier, ShipClass> = { frigate: 'frigate', destroyer: 'destroyer', cruiser: 'cruiser', battlecruiser: 'battlecruiser', battleship: 'battleship', capital: 'carrier', super: 'supercarrier' };
/** 专属舰同级战力约 +15%：三层血量、CPU、能源先 × 1.15 / 1.1 / 1.1，再叠路线修正。 */
const EXCL_BOOST: Partial<Record<keyof Attrs, number>> = { shieldHp: 1.15, armorHp: 1.15, structureHp: 1.15, cpu: 1.1, power: 1.1 };

function mergeMult(...ms: Partial<Record<keyof Attrs, number>>[]): Partial<Record<keyof Attrs, number>> {
  const out: Partial<Record<keyof Attrs, number>> = {};
  for (const m of ms) for (const [k, v] of Object.entries(m) as [keyof Attrs, number][]) out[k] = (out[k] ?? 1) * v;
  return out;
}

export function routeShips(): ShipDef[] {
  const out: ShipDef[] = [];
  for (const route of Object.keys(ROUTE_SHIPS) as Route[]) {
    const def = ROUTE_DEFAULT[route];
    const r = ROUTES[route];
    for (const row of ROUTE_SHIPS[route]) {
      const cls = row.cls ?? TIER_CLASS[row.tier];
      const capital = isCapital(cls);
      const roles = [...(capital ? ['capital'] : []), ...(isSuper(cls) ? ['supercapital'] : []), ...(cls === 'dreadnought' ? ['siege'] : []), ...(cls === 'titan' ? ['titan'] : []), ...(cls === 'carrier' || cls === 'supercarrier' ? ['carrier'] : []), ...(row.roles ?? [])];
      const mech = [...def.mechanics, ...(row.mechanics ?? []), ...(capital ? ['jumpDrive'] : []), ...(cls === 'dreadnought' ? ['siege'] : []), ...(cls === 'titan' ? ['superweapon'] : []), ...(isSuper(cls) ? ['supercapitalOwnership'] : [])];
      // 相位旗舰级固有相位规避；虫群母巢舰不带舰载机机库
      const extraSet: Partial<Attrs> = { ...(row.set ?? {}) };
      if ((cls === 'carrier' || cls === 'supercarrier') && route !== 'chongqun' && extraSet.hangarSlots === undefined) extraSet.hangarSlots = cls === 'carrier' ? 6 : 12;
      const attrs = attrsOf(cls, mergeMult(EXCL_BOOST, def.attrs, row.attrs ?? {}), extraSet);
      // 营垒：武器槽比同级通用舰少 1（槽位表已体现）；智械巡洋以上控制舰
      const pilot = CLASS_PILOT[cls];
      out.push({
        key: row.key,
        name: row.name,
        class: cls,
        grade: 'std',
        slots: row.slots,
        rig: row.tier === 'frigate' || row.tier === 'destroyer' ? 2 : 3,
        attributes: attrs,
        bonuses: row.bonuses ?? def.bonuses,
        modelBase: row.model ?? row.name,
        generic: false,
        lengthM: Math.round(CLASS_BASE[cls].lengthM * 1.05),
        price: EXCL_PRICE[row.tier],
        faction: r.faction,
        route,
        rankRequired: RANK[row.tier],
        roles: [...new Set(roles)],
        mechanics: [...new Set(mech)],
        params: { ...(def.params ?? {}), ...(row.params ?? {}) },
        requiredSkills: [
          { skill: pilot, level: 1 },
          { skill: r.skill, level: ROUTE_LVL[row.tier] },
        ],
        ...(isSuper(cls) ? { moduleSizes: ['XXL'] } : {}),
        ...(row.weaponDamageType ? { weaponDamageType: row.weaponDamageType } : {}),
        ...(capital ? { holds: { fuel: isSuper(cls) ? 30_000 : 10_000 } } : {}),
        ...(route === 'chongqun' ? { holds: { ...(capital ? { fuel: isSuper(cls) ? 30_000 : 10_000 } : {}), biomass: sig2(Math.max(400, (row.set?.hatchBay ?? 2) * 20 * 5)) } } : {}),
        note: [`${r.name}路线 · ${row.role}`, row.note].filter(Boolean).join('；'),
      });
    }
  }
  // 路线先进型变体（2.5）：战列舰后勤 / 隐身突击
  const variant = (o: { key: string; name: string; route: Route; base: string; bonuses: Mod[]; slots: [number, number, number]; roles: string[]; mechanics: string[]; set?: Partial<Attrs>; params?: Record<string, number>; skill: Req; model?: string; note: string }): ShipDef => {
    const r = ROUTES[o.route];
    const def = ROUTE_DEFAULT[o.route];
    return {
      key: o.key,
      name: o.name,
      class: 'battleship',
      grade: 'adv',
      slots: o.slots,
      rig: 3,
      attributes: attrsOf('battleship', mergeMult(EXCL_BOOST, def.attrs, { energyMax: 1.3, energyRegen: 1.4, cpu: 1.1 }), o.set ?? {}),
      bonuses: [def.bonuses[0], ...o.bonuses],
      modelBase: o.model ?? o.name,
      generic: false,
      lengthM: 800,
      price: 270_000_000,
      faction: r.faction,
      route: o.route,
      rankRequired: 4,
      roles: o.roles,
      mechanics: [...new Set([...def.mechanics, ...o.mechanics])],
      params: { ...(def.params ?? {}), ...(o.params ?? {}) },
      upgradeOf: o.base,
      requiredSkills: [{ skill: 'battleship_piloting', level: 4 }, { skill: r.skill, level: 3 }, o.skill],
      note: o.note,
    };
  };
  out.push(
    variant({ key: 'ciguang', name: '慈光', route: 'huidun', base: 'yaori', bonuses: [pl('remoteShieldAmount', 10)], slots: [6, 6, 5], roles: ['logistics'], mechanics: ['remoteRepair'], skill: { skill: 'remote_repair', level: 3 }, note: '辉盾路线先进型 · 战列舰后勤：远程护盾传输量 +10%/级' }),
    variant({ key: 'guben', name: '固本', route: 'yinglei', base: 'jintang', bonuses: [pl('remoteArmorAmount', 10)], slots: [5, 6, 6], roles: ['logistics'], mechanics: ['remoteRepair'], set: { deployBay: 8000 }, params: { deployMax: 2 }, skill: { skill: 'remote_repair', level: 3 }, note: '营垒路线先进型 · 战列舰后勤：远程装甲修复量 +10%/级；部署舱 8,000 m³' }),
    variant({ key: 'suoweina', name: '索薇娜', route: 'huoti', base: 'weilaxi', bonuses: [pl('remoteArmorAmount', 10)], slots: [6, 5, 7], roles: ['logistics'], mechanics: ['remoteRepair', 'regenTransfer'], params: { regenTransferS: 10, regenTransferPctPerS: 0.2 }, skill: { skill: 'remote_repair', level: 3 }, note: '活体路线先进型 · 战列舰后勤：远程装甲修复量 +10%/级；对目标附带 10 s 再生（每秒 0.2% 装甲）' }),
    variant({ key: 'ns_07x', name: 'NS-07X「夜幕」', route: 'qianwang', base: 'ns_07', bonuses: [pl('cloakStrength', 2)], slots: [6, 6, 5], roles: ['stealth'], mechanics: ['cloak'], set: { intrusionStrength: 30 }, params: { decloakLockTimePct: -50, decloakWindowS: 5 }, skill: { skill: 'cloaking', level: 3 }, model: 'NS-07X', note: '潜网路线先进型 · 隐身突击：相干隐身；【补充】脱隐后 5 s 内锁定时间 −50%' }),
  );
  // 智械无人舰（2.4）：不能被玩家驾驶，按“正规”船员等级的固定装配作战
  const uav = (key: string, name: string, cls: ShipClass, slots: [number, number, number], model: string, note: string, price: number): ShipDef => ({
    key,
    name,
    class: cls,
    grade: 'std',
    slots,
    rig: 0,
    attributes: attrsOf(cls, mergeMult({ shieldHp: 0.9, armorHp: 0.9, structureHp: 0.9 }), { rigCapacity: 0 }),
    bonuses: [],
    modelBase: model,
    generic: false,
    lengthM: Math.round(CLASS_BASE[cls].lengthM * 0.8),
    price,
    faction: 'nomos',
    route: 'zhixie',
    rankRequired: 3,
    npcOnly: true,
    roles: ['uav', ...(key === 'na_u2' ? ['tackle'] : [])],
    mechanics: ['uav', 'homologousProtocol'],
    params: { crewGrade: 2 },
    note,
  });
  out.push(
    uav('na_u1', 'NA-U1「工蜂」', 'frigate', [3, 2, 2], 'NA-U1', '智械无人舰（护卫级，导弹）：放在控制舰的无人舰舱里，可以制造、补充；不能被玩家驾驶', 45_000),
    uav('na_u2', 'NA-U2「尖兵」', 'destroyer', [3, 3, 2], 'NA-U2', '智械无人舰（驱逐级，锁定和拦截）：不能被玩家驾驶', 150_000),
  );
  return out;
}
