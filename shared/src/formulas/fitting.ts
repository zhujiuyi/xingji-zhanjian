import type { ConfigPack } from '../config/types';
import type { ErrorCode } from '../protocol/errors';
import { BASE_RESISTS, effectiveHp } from './combat';
import type { Modifier, ModuleSize, ModuleType, ShipAttributes, ShipClassKey, ShipType } from '../config/types';

/**
 * 舰级允许的模块尺寸（《舰船装配与战斗设计》2.7：必须与舰体允许的尺寸匹配）。
 * M4 任务 4：战巡用中型（巨弩另可装大型武器，见 ShipType.moduleSizes）；战列、运输舰以外的大船见下表；超级旗舰用旗舰尺寸，另可装超级尺寸。
 */
export const CLASS_MODULE_SIZE: Record<ShipClassKey, ModuleSize> = {
  frigate: 'S',
  destroyer: 'S',
  cruiser: 'M',
  industrial: 'M',
  mining: 'M',
  battlecruiser: 'M',
  battleship: 'L',
  carrier: 'XL',
  dreadnought: 'XL',
  supercarrier: 'XL',
  titan: 'XL',
  transport: 'M',
  freighter: 'L',
  miningCapital: 'XL',
  capsule: 'S',
};

/** 改装件尺寸（《舰船与装备清单》3.2：小、中、大）：护卫、驱逐小型；巡洋、战巡、工业、采矿、运输中型；战列及以上大型。 */
export const CLASS_RIG_SIZE: Record<ShipClassKey, ModuleSize> = {
  ...CLASS_MODULE_SIZE,
  carrier: 'L',
  dreadnought: 'L',
  supercarrier: 'L',
  titan: 'L',
  miningCapital: 'L',
};

/** 采集船、打捞船（harvestOnly）武器槽能装的模块族（《舰船与装备清单》1.2：采集器、打捞器；打捞船自带牵引，另可装牵引光束）。 */
export const HARVEST_ONLY_FAMILIES: readonly ModuleType['family'][] = ['miner', 'salvager', 'tractorBeam'];

/** 模块尺寸是否适合舰体：通用（U）都行；改装件按 CLASS_RIG_SIZE；其余按舰级尺寸或舰体额外允许的尺寸（M4 任务 4）。 */
export function moduleSizeAllowed(ship: Pick<ShipType, 'class' | 'moduleSizes'>, m: Pick<ModuleType, 'size' | 'slotType'>): boolean {
  if (m.size === 'U') return true;
  if (m.slotType === 'rig') return m.size === CLASS_RIG_SIZE[ship.class];
  return m.size === CLASS_MODULE_SIZE[ship.class] || !!ship.moduleSizes?.includes(m.size);
}

/** 舰船最终属性 + 武器修正倍率（按尺寸）。 */
export interface FittedShip {
  attrs: ShipAttributes;
  weaponDamageMult: Record<ModuleSize, number>;
  weaponTrackingMult: Record<ModuleSize, number>;
}

/** M0 角色技能统一按 3 级计算（技能体系在 M4 接入）。 */
export const M0_SKILL_LEVEL = 3;

/**
 * 计算装配后的舰船属性（《舰船装配与战斗设计》5.11 的简化版：同类先加值、后百分比，暂不做叠加惩罚）。
 * activeModules：当前处于激活状态的主动模块（例如推进加力器），其修正器只在激活期间生效。
 */
export function computeShipAttributes(
  ship: ShipType,
  modules: ModuleType[],
  skillLevel: number,
  activeModules: ModuleType[] = [],
  /** 技能给舰船属性的修正器（M4 任务 8，shipSkillContext） */
  extraMods: Modifier[] = [],
): FittedShip {
  const attrs: ShipAttributes = { ...ship.attributes };
  const dmg: Record<ModuleSize, number> = { S: 1, M: 1, U: 1, L: 1, XL: 1, XXL: 1 };
  const trk: Record<ModuleSize, number> = { S: 1, M: 1, U: 1, L: 1, XL: 1, XXL: 1 };

  const mods: Modifier[] = [];
  for (const b of ship.bonuses) mods.push(b.perLevel ? { ...b, value: b.value * skillLevel } : b);
  for (const m of modules) if (m.slotType === 'passive' && m.modifiers) mods.push(...m.modifiers);
  for (const m of activeModules) if (m.modifiers) mods.push(...m.modifiers);
  mods.push(...extraMods);

  const keyed = attrs as unknown as Record<string, number>;
  // 先加值
  for (const m of mods) {
    if (m.op === 'add' && m.attr in keyed) keyed[m.attr] += m.value;
  }
  // 再百分比
  for (const m of mods) {
    if (m.op !== 'pct') continue;
    const k = 1 + m.value / 100;
    if (m.attr === 'hpAll') {
      attrs.shieldHp *= k;
      attrs.armorHp *= k;
      attrs.structureHp *= k;
    } else if (m.attr.startsWith('weaponDamage:')) {
      dmg[m.attr.slice(13) as ModuleSize] *= k;
    } else if (m.attr.startsWith('weaponTracking:')) {
      trk[m.attr.slice(15) as ModuleSize] *= k;
    } else if (m.attr in keyed) {
      keyed[m.attr] *= k;
    }
  }
  return { attrs, weaponDamageMult: dmg, weaponTrackingMult: trk };
}

// —— 装配校验与装配统计（M1 任务 7；服务端裁决和客户端装配模拟共用）——


export type SlotKind = 'weapon' | 'active' | 'passive' | 'rig';
export interface SlotRef {
  kind: SlotKind;
  index: number;
}
/** 每类槽位装的模块 key，长度 = 舰体槽位数，空槽为 null。 */
export type FittedSlots = Record<SlotKind, (string | null)[]>;

export interface FittingCheck {
  ok: boolean;
  cpuUsed: number;
  cpuMax: number;
  powerUsed: number;
  powerMax: number;
  errors: { slot: SlotRef; code: ErrorCode; reason: 'size' | 'slotType' | 'harvestOnly' | 'limitGroup' | 'cpu' | 'power' | 'unknown' }[];
}

export const SLOT_KINDS: SlotKind[] = ['weapon', 'active', 'passive', 'rig'];

export function emptySlots(ship: ShipType): FittedSlots {
  return {
    weapon: Array(ship.slots.weapon).fill(null),
    active: Array(ship.slots.active).fill(null),
    passive: Array(ship.slots.passive).fill(null),
    rig: Array(ship.slots.rig).fill(null),
  };
}

/** 按配置装配方案（模块按 武器、主动、被动 顺序）得到槽位表。 */
export function slotsFromModules(ship: ShipType, keys: string[], pack: ConfigPack): FittedSlots {
  const s = emptySlots(ship);
  const next: Record<SlotKind, number> = { weapon: 0, active: 0, passive: 0, rig: 0 };
  for (const k of keys) {
    const m = pack.modules[k];
    // 舱位物品（无人机、舰载机、部署件，M4）不占槽位
    if (!m || m.slotType === 'bay') continue;
    s[m.slotType][next[m.slotType]++] = k;
  }
  return s;
}

export const slotModules = (slots: FittedSlots, pack: ConfigPack): ModuleType[] =>
  SLOT_KINDS.flatMap((k) => slots[k]).filter((k): k is string => !!k).map((k) => pack.modules[k]).filter(Boolean);

/**
 * 装配校验（《舰船装配与战斗设计》3.8 的顺序）：① 槽位类型和尺寸（采集船武器槽只能装采集器）→ ② 路线专属（M1 无）→ ③ 技能（M1 恒通过）
 * → ④ 同类限装（推进器限 1）→ ⑤ CPU、能源 → ⑥ 通过后由调用方重算属性。
 */
export function validateFitting(ship: ShipType, slots: FittedSlots, pack: ConfigPack): FittingCheck {
  const errors: FittingCheck['errors'] = [];
  let cpu = 0;
  let power = 0;
  let propulsion = 0;
  for (const kind of SLOT_KINDS) {
    const list = slots[kind] ?? [];
    if (list.length > ship.slots[kind]) {
      for (let i = ship.slots[kind]; i < list.length; i++) if (list[i]) errors.push({ slot: { kind, index: i }, code: 'INVALID_INPUT', reason: 'slotType' });
    }
    list.forEach((key, index) => {
      if (!key || index >= ship.slots[kind]) return;
      const m = pack.modules[key];
      const slot = { kind, index };
      if (!m) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'unknown' });
      if (m.slotType !== kind) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'slotType' });
      // 采集船的武器槽只能装采集器（M2，《舰船与装备清单》1.2）；M4 打捞船另可装打捞器、牵引光束
      if (kind === 'weapon' && ship.harvestOnly && !HARVEST_ONLY_FAMILIES.includes(m.family)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'harvestOnly' });
      if (!moduleSizeAllowed(ship, m)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'size' });
      if (m.limitGroup === 'propulsion' && ++propulsion > 1) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'limitGroup' });
      cpu += m.cpu;
      power += m.power;
      if (cpu > ship.attributes.cpu) errors.push({ slot, code: 'NOT_ENOUGH_CPU', reason: 'cpu' });
      else if (power > ship.attributes.power) errors.push({ slot, code: 'NOT_ENOUGH_POWER', reason: 'power' });
    });
  }
  return { ok: errors.length === 0, cpuUsed: cpu, cpuMax: ship.attributes.cpu, powerUsed: power, powerMax: ship.attributes.power, errors };
}

export interface FittingStats {
  attrs: ShipAttributes;
  /** 有效血量（2.6） */
  ehp: number;
  /** 面板 DPS（2.6） */
  dps: number;
  alignTime: number;
  /** 武器 + 主动模块全开时能量是否稳定；不稳定时 capDurationS 为耗尽秒数 */
  capStable: boolean;
  capDurationS: number | null;
}

/** 装配统计（装配窗口中间的属性面板）。 */
export function fittingStats(ship: ShipType, slots: FittedSlots, pack: ConfigPack, skillLevel: number): FittingStats {
  const mods = slotModules(slots, pack);
  const f = computeShipAttributes(ship, mods, skillLevel);
  const a = f.attrs;
  const ehp = effectiveHp({ shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp }, BASE_RESISTS);
  let dps = 0;
  let drain = 0;
  for (const m of mods) {
    if (m.damage && m.cycleTime) {
      const d = m.damage.kin + m.damage.therm + m.damage.exp + m.damage.cor;
      dps += (d * f.weaponDamageMult[m.size]) / m.cycleTime;
    }
    if (m.energyCost && m.cycleTime) drain += m.energyCost / m.cycleTime;
  }
  const net = drain - a.energyRegen;
  const capStable = net <= 0;
  return { attrs: a, ehp, dps, alignTime: a.alignTime * (a.mass / ship.attributes.mass) * a.agility, capStable, capDurationS: capStable ? null : a.energyMax / net };
}
