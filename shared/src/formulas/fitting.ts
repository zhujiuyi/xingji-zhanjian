import { baseOf, canInstall } from '../tech/spec';
import type { ConfigPack } from '../config/types';
import { implantedModule } from './implants';
import type { ErrorCode } from '../protocol/errors';
import { BASE_RESISTS, damageTotal, effectiveHp, type Layer, type Resists } from './combat';
import { fusionEquipmentKeys, mountedReplicaEquipment } from './fusion';
import type { ShipSkillContext } from './skills';
import type { DamageType, DamageVector, Modifier, ModuleSize, ModuleType, ShipAttributes, ShipClassKey, ShipType } from '../config/types';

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

/** 舰船最终属性、伤害和追踪倍率、各层抗性。 */
export interface FittedShip {
  attrs: ShipAttributes;
  weaponDamageMult: Record<ModuleSize, number>;
  damageTypeMult: DamageVector;
  missileDamageMult: number;
  droneDamageMult: number;
  weaponTrackingMult: Record<ModuleSize, number>;
  weaponRangeMult: number;
  missileFlightTimeMult: number;
  missileExplosionVelocityMult: number;
  resists: Resists;
}

/** M0 角色技能统一按 3 级计算（技能体系在 M4 接入）。 */
export const M0_SKILL_LEVEL = 3;

/**
 * 叠加权重（《舰船装配与战斗设计》5.11，暂定）：同属性、同方向的有惩罚百分比按数值绝对值从大到小排序，
 * 第 1 个 100%，第 2 个 75%，第 3 个 50%，第 4 个 25%，第 5 个起 0。
 */
export const STACKING_WEIGHTS: readonly number[] = [1, 0.75, 0.5, 0.25];

/** 第 i 个（从 0 起）有惩罚修正的叠加权重 */
export const stackingWeight = (i: number): number => STACKING_WEIGHTS[i] ?? 0;

/**
 * 一组有惩罚百分比的合计倍率：正面一组、负面一组，各自按绝对值从大到小乘叠加权重后连乘。
 * Π(1 + 百分比_i / 100 × 叠加权重_i)
 */
export function stackedMultiplier(pcts: number[]): number {
  let k = 1;
  for (const sign of [1, -1]) {
    const g = pcts.filter((v) => Math.sign(v) === sign).sort((a, b) => Math.abs(b) - Math.abs(a));
    g.forEach((v, i) => (k *= 1 + (v / 100) * stackingWeight(i)));
  }
  return k;
}

const DAMAGE_TYPES: readonly DamageType[] = ['kin', 'therm', 'exp', 'cor'];
const RESIST_LAYERS: readonly Layer[] = ['shield', 'armor', 'structure'];
const RESIST_ATTRIBUTE = /^(?:resist(?:All(?:Layers)?|_(?:kin|therm|exp|cor))|(?:shield|armor|structure)Resist(?:All|_(?:kin|therm|exp|cor)))$/;

/** 《舰船装配与战斗设计》5.2。每层、每种伤害各自叠加抗性，负面效果直接扣百分点。 */
function fittedResists(freeMods: Modifier[], equipmentMods: Modifier[], equipment: ModuleType[]): Resists {
  const free = freeMods.filter((mod) => RESIST_ATTRIBUTE.test(mod.attr));
  const stacked = equipmentMods.filter((mod) => RESIST_ATTRIBUTE.test(mod.attr));
  for (const module of equipment) {
    for (const [attr, value] of Object.entries(module.params ?? {})) {
      if (RESIST_ATTRIBUTE.test(attr)) stacked.push({ attr, value, op: 'pct' });
    }
  }
  if (!free.length && !stacked.length) return BASE_RESISTS;

  const result: Resists = { shield: { ...BASE_RESISTS.shield }, armor: { ...BASE_RESISTS.armor }, structure: { ...BASE_RESISTS.structure } };
  for (const layer of RESIST_LAYERS) {
    for (const damage of DAMAGE_TYPES) {
      const attrs = ['resistAll', 'resistAllLayers', `resist_${damage}`, `${layer}ResistAll`, `${layer}Resist_${damage}`];
      let base = BASE_RESISTS[layer][damage];
      let vulnerability = 1;
      let reduction = 0;
      const penalties: number[] = [];
      for (const mod of free) {
        if (!attrs.includes(mod.attr)) continue;
        if (mod.value < 0) reduction -= mod.value / 100;
        else if (mod.op === 'add') base += mod.value / 100;
        else vulnerability *= 1 - mod.value / 100;
      }
      for (const mod of stacked) {
        if (!attrs.includes(mod.attr)) continue;
        if (mod.value < 0) reduction -= mod.value / 100;
        else if (mod.op === 'add') base += mod.value / 100;
        else penalties.push(-mod.value);
      }
      result[layer][damage] = Math.max(0, Math.min(0.8, 1 - (1 - base) * vulnerability * stackedMultiplier(penalties) - reduction));
    }
  }
  return result;
}

/** 装配后的单发伤害，供实时战斗、数值结算和装配面板共用。 */
export function fittedDamage(fitting: FittedShip, module: Pick<ModuleType, 'family' | 'size'>, damage: DamageVector): DamageVector {
  const sizeBonus = module.family === 'drone' ? 1 : fitting.weaponDamageMult[module.size];
  const familyBonus = module.family === 'missile' ? fitting.missileDamageMult : module.family === 'drone' ? fitting.droneDamageMult : 1;
  const k = sizeBonus * familyBonus;
  const byType = fitting.damageTypeMult;
  return { kin: damage.kin * byType.kin * k, therm: damage.therm * byType.therm * k, exp: damage.exp * byType.exp * k, cor: damage.cor * byType.cor * k };
}

/** 从可用的炮塔和导弹中，按同型号合计每秒伤害选主武器。传入已计算装配伤害的模块时省略 fitting。 */
type WeaponRating = Pick<ModuleType, 'key' | 'family' | 'size' | 'damage' | 'cycleTime'>;

export function dominantWeapon<T>(modules: readonly T[], weaponOf: (module: T) => WeaponRating | undefined, fitting?: FittedShip): T | undefined {
  let primary: T | undefined;
  let first: WeaponRating | undefined;
  let firstCount = 0;
  // 同型号装配不需要构建分组。
  let otherGroups: Map<string, { module: T; weapon: WeaponRating; count: number }> | undefined;
  for (const module of modules) {
    const weapon = weaponOf(module);
    if (!weapon?.damage || (weapon.family !== 'turret' && weapon.family !== 'missile')) continue;
    if (!first) {
      first = weapon;
      primary = module;
    }
    if (weapon.key === first.key) {
      firstCount++;
      continue;
    }
    otherGroups ??= new Map();
    const group = otherGroups.get(weapon.key);
    if (group) group.count++;
    else otherGroups.set(weapon.key, { module, weapon, count: 1 });
  }
  if (!first || !otherGroups) return primary;

  const dps = (weapon: WeaponRating) => damageTotal(fitting ? fittedDamage(fitting, weapon, weapon.damage!) : weapon.damage!) / (weapon.cycleTime ?? 1);
  let bestDps = dps(first) * firstCount;
  let bestKey = first.key;
  for (const { module, weapon, count } of otherGroups.values()) {
    const totalDps = dps(weapon) * count;
    if (totalDps > bestDps || (totalDps === bestDps && weapon.key < bestKey)) {
      primary = module;
      bestDps = totalDps;
      bestKey = weapon.key;
    }
  }
  return primary;
}

/** 应用装配的炮塔射程、导弹飞行时间和爆炸速度。 */
export function withFittedWeapon(module: ModuleType, fitting: FittedShip): ModuleType {
  const range = fitting.weaponRangeMult;
  if (module.family === 'turret' && range !== 1) {
    return { ...module, optimal: (module.optimal ?? 0) * range, falloff: (module.falloff ?? 0) * range };
  }
  if (module.family === 'missile' && module.missile) {
    const flight = range * fitting.missileFlightTimeMult;
    const velocity = fitting.missileExplosionVelocityMult;
    if (flight === 1 && velocity === 1) return module;
    return { ...module, missile: { ...module.missile, flightTime: module.missile.flightTime * flight,
      explosionVelocity: module.missile.explosionVelocity * velocity } };
  }
  return module;
}

/**
 * 计算装配后的舰船属性（《舰船装配与战斗设计》5.11）：
 * 最终值 = (基础值 + Σ加值) × Π(1 + 无惩罚百分比) × Π(1 + 有惩罚百分比_i × 叠加权重_i)。
 * - 加值（装甲板、护盾扩展器等）直接相加，不受叠加惩罚；
 * - 无惩罚百分比：舰体加成（含路线固有）、技能（extraMods）逐项相乘；
 * - 有惩罚百分比：被动模块、改装件、激活中的主动模块按目标属性和方向分组，按 stackedMultiplier 叠加。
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
  const cloakStrength = modules.find((m) => m.limitGroup === 'cloak')?.params?.cloakStrength;
  if (cloakStrength != null) attrs.cloakStrength = cloakStrength;
  const weaponDamageMult: Record<ModuleSize, number> = { S: 1, M: 1, U: 1, L: 1, XL: 1, XXL: 1 };
  const weaponTrackingMult: Record<ModuleSize, number> = { ...weaponDamageMult };
  const damageTypeMult: DamageVector = { kin: 1, therm: 1, exp: 1, cor: 1 };
  let missileDamageMult = 1;
  let droneDamageMult = 1;
  let weaponRangeMult = 1;
  let missileFlightTimeMult = 1;
  let missileExplosionVelocityMult = 1;

  const free: Modifier[] = [];
  for (const b of ship.bonuses) free.push(b.perLevel ? { ...b, value: b.value * skillLevel } : b);
  if (ship.route === 'tiebi') {
    free.push({ attr: 'armorResist_exp', op: 'add', value: ship.params?.armorResistExp ?? 15 });
    free.push({ attr: 'armorResist_cor', op: 'add', value: ship.params?.armorResistCor ?? 15 });
  }
  free.push(...extraMods);
  const equipment = modules.filter((m) => m.slotType === 'passive' || m.slotType === 'rig');
  equipment.push(...activeModules.filter((m) => m.slotType !== 'passive' && m.slotType !== 'rig'));
  const penal = equipment.flatMap((m) => m.modifiers ?? []);
  for (const module of equipment) {
    if (module.slotType === 'rig' && module.params?.weaponRange != null) {
      penal.push({ attr: 'weaponRange', op: 'pct', value: module.params.weaponRange });
    }
  }

  const keyed = attrs as unknown as Record<string, number>;
  // 1、2：基础值 + 加值
  for (const m of [...free, ...penal]) {
    if (m.op === 'add' && m.attr in keyed) keyed[m.attr] += m.value;
  }
  // 按目标属性乘倍率（hpAll 拆到三层）
  const apply = (attr: string, k: number) => {
    if (attr === 'hpAll') {
      attrs.shieldHp *= k;
      attrs.armorHp *= k;
      attrs.structureHp *= k;
    } else if (attr === 'weaponDamage') {
      for (const size of Object.keys(weaponDamageMult) as ModuleSize[]) weaponDamageMult[size] *= k;
      droneDamageMult *= k;
    } else if (attr.startsWith('weaponDamage:')) {
      weaponDamageMult[attr.slice(13) as ModuleSize] *= k;
    } else if (attr.startsWith('weaponTracking:')) {
      weaponTrackingMult[attr.slice(15) as ModuleSize] *= k;
    } else if (attr.startsWith('weaponDamageType:')) {
      damageTypeMult[attr.slice('weaponDamageType:'.length) as DamageType] *= k;
    } else if (attr === 'missileDamage') {
      missileDamageMult *= k;
    } else if (attr === 'droneDamage') {
      droneDamageMult *= k;
    } else if (attr === 'weaponRange') {
      weaponRangeMult *= k;
    } else if (attr === 'missileFlightTime') {
      missileFlightTimeMult *= k;
    } else if (attr === 'missileExplosionVelocity') {
      missileExplosionVelocityMult *= k;
    } else if (attr in keyed) {
      keyed[attr] *= k;
    }
  };
  // 3：无惩罚百分比逐项相乘
  for (const m of free) if (m.op === 'pct') apply(m.attr, 1 + m.value / 100);
  // 4：有惩罚百分比按属性分组叠加
  const groups = new Map<string, number[]>();
  for (const m of penal) {
    if (m.op !== 'pct') continue;
    for (const attr of m.attr === 'hpAll' ? ['shieldHp', 'armorHp', 'structureHp'] : [m.attr]) {
      const g = groups.get(attr) ?? [];
      g.push(m.value);
      groups.set(attr, g);
    }
  }
  for (const [attr, pcts] of groups) apply(attr, stackedMultiplier(pcts));
  return { attrs, weaponDamageMult, damageTypeMult, missileDamageMult, droneDamageMult, weaponTrackingMult, weaponRangeMult,
    missileFlightTimeMult, missileExplosionVelocityMult, resists: fittedResists(free, penal, equipment) };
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
  rigUsed: number;
  rigMax?: number;
  errors: { slot: SlotRef; code: ErrorCode; reason: 'tier' | 'size' | 'slotType' | 'harvestOnly' | 'limitGroup' | 'cpu' | 'power' | 'unknown' | 'route' | 'role' | 'rigCapacity' | 'turretHardpoint' | 'missileHardpoint' }[];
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
 * 检查槽位、尺寸、舰体适用范围、限装组和装配余量。实装时由服务端单独核对角色技能和物品所属势力。
 */
export function weaponHardpoint(module: ModuleType): 'turret' | 'missile' | null {
  if (module.slotType !== 'weapon') return null;
  return module.family === 'turret' || module.family === 'missile' ? module.family : null;
}

export function validateFitting(
  ship: ShipType, slots: FittedSlots, pack: ConfigPack, skills?: ShipSkillContext, isOnline: (slot: SlotRef) => boolean = () => true,
): FittingCheck {
  const errors: FittingCheck['errors'] = [];
  const equipped: { module: ModuleType; slot: SlotRef }[] = [];
  const limitGroups = new Set<ModuleType['limitGroup']>();
  const hardpointUsed = { turret: 0, missile: 0 };
  const roles = new Set(ship.roles ?? []);
  const fusionModules = pack.fusion?.designs[baseOf(ship.key)] ? new Set(fusionEquipmentKeys(pack.fusion, ship.key)) : null;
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
      if (!canInstall(ship,m)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'tier' });
      if (m.slotType !== kind) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'slotType' });
      // 采集船的武器槽只能装采集器（M2，《舰船与装备清单》1.2）；M4 打捞船另可装打捞器、牵引光束
      if (kind === 'weapon' && ship.harvestOnly && !HARVEST_ONLY_FAMILIES.includes(m.family)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'harvestOnly' });
      if (!moduleSizeAllowed(ship, m)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'size' });
      if (m.route && (fusionModules ? !fusionModules.has(baseOf(key)) : m.route !== ship.route)) {
        return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'route' });
      }
      if ((m.requiresRole && !m.requiresRole.some((role) => roles.has(role))) || m.forbidRole?.some((role) => roles.has(role))) {
        return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'role' });
      }
      if (m.limitGroup) {
        if (limitGroups.has(m.limitGroup)) return void errors.push({ slot, code: 'INVALID_INPUT', reason: 'limitGroup' });
        limitGroups.add(m.limitGroup);
      }
      const hardpoint = weaponHardpoint(m);
      if (hardpoint && ship.hardpoints && ++hardpointUsed[hardpoint] > ship.hardpoints[hardpoint]) {
        errors.push({ slot, code: 'INVALID_INPUT', reason: hardpoint === 'turret' ? 'turretHardpoint' : 'missileHardpoint' });
      }
      equipped.push({ module: mountedReplicaEquipment(pack.fusion, ship.key, m), slot });
    });
  }
  const modules = equipped.filter(({ slot }) => isOnline(slot)).map(({ module }) => module);
  const { cpu: cpuMax, power: powerMax, rigCapacity: rigMax } = computeShipAttributes(ship, modules, skills?.bonusLevel ?? M0_SKILL_LEVEL, [], skills?.mods).attrs;
  let cpuUsed = 0;
  let powerUsed = 0;
  let rigUsed = 0;
  for (const { module, slot } of equipped) {
    rigUsed += module.rigCost ?? 0;
    if (slot.kind === 'rig' && rigMax != null && rigUsed > rigMax) errors.push({ slot, code: 'INVALID_INPUT', reason: 'rigCapacity' });
    if (!isOnline(slot)) continue;
    cpuUsed += module.cpu;
    powerUsed += module.power;
    if (cpuUsed > cpuMax + 1e-9) errors.push({ slot, code: 'NOT_ENOUGH_CPU', reason: 'cpu' });
    else if (powerUsed > powerMax + 1e-9) errors.push({ slot, code: 'NOT_ENOUGH_POWER', reason: 'power' });
  }
  return { ok: errors.length === 0, cpuUsed, cpuMax, powerUsed, powerMax, rigUsed, rigMax, errors };
}

export interface FittingStats {
  attrs: ShipAttributes;
  resists: Resists;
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
export function fittingStats(ship: ShipType, slots: FittedSlots, pack: ConfigPack, skillLevel: number, skillMods: Modifier[] = []): FittingStats {
  const mods = slotModules(slots, pack).map((module) => implantedModule(mountedReplicaEquipment(pack.fusion, ship.key, module), skillMods));
  const f = computeShipAttributes(ship, mods, skillLevel, [], skillMods);
  const a = f.attrs;
  const ehp = effectiveHp({ shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp }, f.resists);
  let dps = 0;
  let drain = 0;
  for (const m of mods) {
    if (m.damage && m.cycleTime) dps += damageTotal(fittedDamage(f, m, m.damage)) / m.cycleTime;
    if (m.energyCost && m.cycleTime) drain += m.energyCost / m.cycleTime;
  }
  const net = drain - a.energyRegen;
  const capStable = net <= 0;
  return { attrs: a, resists: f.resists, ehp, dps, alignTime: a.alignTime * (a.mass / ship.attributes.mass) * a.agility, capStable, capDurationS: capStable ? null : a.energyMax / net };
}
