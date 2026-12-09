import type { ConfigPack } from '../config/types';
import { damageTotal, effectiveHp } from './combat';
import { computeShipAttributes, fittedDamage, M0_SKILL_LEVEL, withFittedRange } from './fitting';
import { mountedReplicaEquipment } from './fusion';
import type { Morale, SupplyBand } from '../military/types';

/**
 * 兵力点（《经济与产业设计》10.2）：护卫 1、驱逐 2、巡洋 4、战巡 8、战列 16、旗舰级 60、超级旗舰 300。
 * 招募上限、驻军目标、战报对比条都用这一个函数（M3 全局约束）。民用舰按护卫计。
 */
const STRENGTH: Record<string, number> = {
  frigate: 1,
  destroyer: 2,
  cruiser: 4,
  battlecruiser: 8,
  battleship: 16,
  carrier: 60,
  dreadnought: 60,
  supercarrier: 300,
  titan: 300,
};

export function strengthOf(shipClass: string): number {
  return STRENGTH[shipClass] ?? 1;
}

/** 一艘舰船的日租 = 兵力点 × 每兵力点日租（M3 拍板 2，《经济与产业设计》9.3）。 */
export function dailyRentOf(strength: number, rentPerStrength: number): number {
  return strength * rentPerStrength;
}

/** 指挥官日薪 = 每级日薪 × 等级（M3 拍板 2）。 */
export function commanderWageOf(level: number, wagePerLevel: number): number {
  return wagePerLevel * level;
}

/** 一艘 NPC 舰船按标准装配的战斗数值（三层血量、面板 DPS、有效血量、速度、信号半径、射程）。 */
export interface HullCombat {
  fitting: string;
  shield: number;
  armor: number;
  hull: number;
  ehp: number;
  dps: number;
  maxSpeed: number;
  signature: number;
  /** 主武器最佳射程 + 失准距离（米），没有武器为 0 */
  range: number;
  /** 主武器（DPS 最高的武器模块）的族和尺寸，没有武器为 null */
  weaponFamily: string | null;
  weaponSize: string | null;
  /** 自身和远程维修量（hp/s，M4 任务 4d：数值结算按 60 秒折进 ehp） */
  repairPerS: number;
  /** 无人机伤害（hp/s，已计入 dps） */
  droneDps: number;
}

/** 数值结算里把维修量折算成有效血量的时长（秒，暂定，M4 工程决定 16） */
export const REPAIR_HORIZON_S = 60;

const combatCache = new WeakMap<ConfigPack, Map<string, HullCombat | null>>();

/** 舰型的标准装配：key 以 _std 结尾的优先，否则取第一份同舰型的装配。 */
export function standardFittingOf(pack: ConfigPack, typeKey: string): string | null {
  const all = Object.values(pack.fittings).filter((f) => f.shipType === typeKey);
  return (all.find((f) => f.key.endsWith('_std')) ?? all[0])?.key ?? null;
}

/** 舰型按标准装配、技能 3 级（M2 工程决定 1）的战斗数值；没有装配或舰型时返回 null。结果按配置包缓存。 */
export function hullCombatOf(pack: ConfigPack, typeKey: string): HullCombat | null {
  let m = combatCache.get(pack);
  if (!m) combatCache.set(pack, (m = new Map()));
  if (m.has(typeKey)) return m.get(typeKey)!;
  const ship = pack.ships[typeKey];
  const fit = standardFittingOf(pack, typeKey);
  let r: HullCombat | null = null;
  if (ship && fit) {
    // NPC 使用标准武器和模块，不装改装件（《舰船装配与战斗设计》6.2）。
    const modules = pack.fittings[fit].modules.map((key) => pack.modules[key]).filter(Boolean)
      .map((module) => mountedReplicaEquipment(pack.fusion, ship.key, module));
    const fitted = computeShipAttributes(ship, modules, M0_SKILL_LEVEL);
    const a = fitted.attrs;
    let range = 0;
    let best = -1;
    let weaponFamily: string | null = null;
    let weaponSize: string | null = null;
    let repairPerS = 0;
    let dps = 0;
    let droneDps = 0;
    for (const mod of modules) {
      const p = mod.params ?? {};
      const cyc = mod.cycleTime || p.cycleS || 1;
      if (mod.damage) {
        const weapon = withFittedRange(mod, fitted.weaponRangeMult);
        range = Math.max(range, weapon.missile ? weapon.missile.speed * weapon.missile.flightTime : (weapon.optimal ?? 0) + (weapon.falloff ?? 0));
        const damagePerS = damageTotal(fittedDamage(fitted, mod, mod.damage)) / cyc;
        if (mod.cycleTime || mod.family === 'drone') dps += damagePerS;
        if (mod.family === 'drone') droneDps += damagePerS;
        if (damagePerS > best) {
          best = damagePerS;
          weaponFamily = mod.family;
          weaponSize = mod.size;
        }
      }
      if (['shieldBooster', 'armorRepairer', 'remoteShield', 'remoteArmor', 'remoteHull'].includes(mod.family)) repairPerS += (p.shieldRepair ?? p.armorRepair ?? p.hullRepair ?? 0) / cyc;
      if (mod.family === 'drone' && !mod.damage && p.repair) repairPerS += p.repair / cyc;
    }
    r = {
      fitting: fit,
      shield: a.shieldHp,
      armor: a.armorHp,
      hull: a.structureHp,
      ehp: effectiveHp({ shield: a.shieldHp, armor: a.armorHp, structure: a.structureHp }, fitted.resists) + repairPerS * REPAIR_HORIZON_S,
      dps,
      repairPerS,
      droneDps,
      maxSpeed: a.maxSpeed,
      signature: a.signature,
      range,
      weaponFamily,
      weaponSize,
    };
  }
  m.set(typeKey, r);
  return r;
}

// —— 指挥官（《舰船装配与战斗设计》5.12） ——

export type CommandStat = 'attack' | 'defense' | 'mobility' | 'logistics';
export const COMMAND_STATS: readonly CommandStat[] = ['attack', 'defense', 'mobility', 'logistics'];
export type CommandStats = Record<CommandStat, number>;
/** 每项属性上限、每级获得的点数 */
export const STAT_MAX = 10;
export const POINTS_PER_LEVEL = 3;
/** 玩家指挥属性 = 技能等级 × 2（M2 工程决定 1：技能统一按 3 级 → 6 点） */
export const PLAYER_COMMAND_SKILL = 3;
export const playerCommandStats = (skill = PLAYER_COMMAND_SKILL): CommandStats => ({ attack: skill * 2, defense: skill * 2, mobility: skill * 2, logistics: skill * 2 });
/** 玩家“战术指挥”技能等级（技能统一按 3 级） */
export const PLAYER_TACTICS_SKILL = 3;

/** 等级可用的舰队战术技能数：1～3 级 1 个，4～6 级 2 个，7～9 级 3 个，10 级 4 个。 */
export function tacticSlotsOf(level: number): number {
  return level >= 10 ? 4 : level >= 7 ? 3 : level >= 4 ? 2 : 1;
}

/** 中队决策间隔（6.1：10 s − 0.6 s × 指挥官等级，没有指挥官为 10 s）。 */
export function decisionIntervalOf(level: number | null): number {
  return 10 - 0.6 * (level ?? 0);
}

/** 累计经验对应的等级（xpToLevel[i] = 升到 i + 2 级所需的累计经验）。 */
export function levelOfXp(xp: number, xpToLevel: readonly number[]): number {
  let lv = 1;
  for (const need of xpToLevel) if (xp >= need) lv++;
  return Math.min(10, lv);
}

/**
 * 按特性倾向分配 n 点属性：每点优先给倾向项，倾向项满了或没有倾向时给当前最低的一项；每项不超过 10。
 * pick(k) 返回 0～k−1 的随机整数（同分时决定给哪一项，测试可注入）。
 */
export function allocatePoints(stats: CommandStats, n: number, lean: CommandStat | null, pick: (k: number) => number): CommandStats {
  const s = { ...stats };
  for (let i = 0; i < n; i++) {
    // 每级 3 点：2 点给倾向项，1 点给最低项，保证有短板但不会全压在一项上
    const toLean = lean != null && i % POINTS_PER_LEVEL !== POINTS_PER_LEVEL - 1 && s[lean] < STAT_MAX;
    if (toLean) {
      s[lean!]++;
      continue;
    }
    const open = COMMAND_STATS.filter((k) => s[k] < STAT_MAX);
    if (!open.length) break;
    const low = Math.min(...open.map((k) => s[k]));
    const cands = open.filter((k) => s[k] === low);
    s[cands[pick(cands.length)]]++;
  }
  return s;
}

/** 特性修正器（与配置 MilitaryConfig.traits 同一写法）。 */
export interface TraitModifier {
  stat: string;
  op: 'add' | 'mul';
  value: number;
  when?: string;
}

/** 指挥官给舰队的倍率和加值（数值结算、实时模拟落地共用）。 */
export interface FleetCommandMods {
  damage: number;
  hp: number;
  speed: number;
  /** 对准时间倍率（越小越快） */
  align: number;
  repair: number;
  /** 抗性加值（0.05 = +5 个百分点） */
  resist: number;
  /** 撤退阈值加值（0.10 = 晚撤 10 个百分点） */
  retreatAt: number;
}

export const NO_COMMAND_MODS: FleetCommandMods = { damage: 1, hp: 1, speed: 1, align: 1, repair: 1, resist: 0, retreatAt: 0 };

/**
 * 舰队的指挥修正（5.12）：NPC 指挥官属性；玩家亲自带队时每项取玩家与指挥官中较高的一方；
 * 玩家在场实时指挥时伤害和维修量再 +5%；特性按 when 条件生效（garrison = 驻守状态）。
 */
export function fleetCommandMods(o: {
  commander: CommandStats | null;
  traits: TraitModifier[][];
  player?: CommandStats | null;
  present?: boolean;
  garrison?: boolean;
}): FleetCommandMods {
  const st: CommandStats = { attack: 0, defense: 0, mobility: 0, logistics: 0 };
  for (const k of COMMAND_STATS) st[k] = Math.max(o.commander?.[k] ?? 0, o.player?.[k] ?? 0);
  const m: FleetCommandMods = {
    damage: 1 + st.attack * 0.01,
    hp: 1 + st.defense * 0.01,
    speed: 1 + st.mobility * 0.01,
    align: 1 - st.mobility * 0.01,
    repair: 1 + st.logistics * 0.02,
    resist: 0,
    retreatAt: 0,
  };
  for (const list of o.traits) {
    for (const t of list) {
      if (t.when === 'garrison' && !o.garrison) continue;
      const key = t.stat === 'resistAll' ? 'resist' : t.stat === 'maxSpeed' ? 'speed' : t.stat;
      if (!(key in m)) continue;
      const k = key as keyof FleetCommandMods;
      m[k] = t.op === 'mul' ? m[k] * t.value : m[k] + t.value;
    }
  }
  if (o.present) {
    m.damage *= 1.05;
    m.repair *= 1.05;
  }
  return m;
}

// ———————————————— M6 任务 8：补给、士气、指挥官命运、船坞招募（《舰船装配与战斗设计》5.13、8.5；《经济与产业设计》8.3、9.4、11.3；M6 工程决定 7、10、11） ————————————————

/** 补给值的档位：配置 `supply.bands` 按下限从高到低；第一档 full、最后一档 critical、中间 low。 */
export function supplyBandOf(supply: number, bands: readonly SupplyBandRule[]): { band: SupplyBand; rule: SupplyBandRule } {
  const s = Math.max(0, Math.min(1, supply));
  const found = bands.findIndex((b) => s >= b.min);
  const idx = found < 0 ? bands.length - 1 : found;
  const band: SupplyBand = idx === 0 ? 'full' : idx === bands.length - 1 ? 'critical' : 'low';
  return { band, rule: bands[idx] };
}

/** 一档补给的规则（与 SupplyConfig.bands 同形） */
export interface SupplyBandRule {
  min: number;
  damage: number;
  repair: number;
  attritionPerHour?: number;
}

/** 补给与士气的修正器（只作用于 NPC 舰队，按“无惩罚百分比”接入实时与数值结算，5.13） */
export interface SupplyMods {
  /** 伤害倍率（补给档 × 士气） */
  damage: number;
  /** 维修量倍率（补给档） */
  repair: number;
  /** 撤退阈值提前量（崩溃 0.2：已损失战力比例达到 retreatAt − 0.2 就撤） */
  retreatShift: number;
  /** 断供档每小时减员比例（0 = 不减员） */
  attritionPerHour: number;
  band: SupplyBand;
}

export const NO_SUPPLY_MODS: SupplyMods = { damage: 1, repair: 1, retreatShift: 0, attritionPerHour: 0, band: 'full' };

/** 补给值 + 士气 → 修正器（5.13：补给档的伤害、维修量；士气低落伤害 × 0.9，崩溃 × 0.75 且撤退阈值提前 20 个百分点） */
export function supplyModsOf(
  supply: number,
  morale: Morale,
  cfg: { bands: readonly SupplyBandRule[]; morale: { low: { damage: number }; broken: { damage: number; retreatShift: number } } },
): SupplyMods {
  const { band, rule } = supplyBandOf(supply, cfg.bands);
  const md = morale === 'low' ? cfg.morale.low.damage : morale === 'broken' ? cfg.morale.broken.damage : 1;
  return {
    damage: rule.damage * md,
    repair: rule.repair,
    retreatShift: morale === 'broken' ? cfg.morale.broken.retreatShift : 0,
    attritionPerHour: rule.attritionPerHour ?? 0,
    band,
  };
}

/**
 * 一段时间后的补给值（工程决定 10）：远征时非己方领土交战每分钟 −combatPerMin、行军每小时 −marchPerHour、停驻不变；
 * 不在远征（己方领土 / 有补给舰 / 己方带船坞空间站 50 km 内）每小时恢复 recoverPerHour；starved（补给仓库物资不足）时不恢复。结果夹在 0～1。
 */
export function nextSupply(
  supply: number,
  o: { dtS: number; expedition: boolean; combat: boolean; marching: boolean; starved?: boolean },
  cfg: { drain: { combatPerMin: number; marchPerHour: number }; recoverPerHour: number },
): number {
  let d = 0;
  if (o.expedition) {
    if (o.combat) d = -cfg.drain.combatPerMin * (o.dtS / 60);
    else if (o.marching) d = -cfg.drain.marchPerHour * (o.dtS / 3600);
  } else if (!o.starved) d = cfg.recoverPerHour * (o.dtS / 3600);
  return Math.max(0, Math.min(1, supply + d));
}

/** 欠饷天数 → 士气或解散（工程决定 7：1 天低落、3 天崩溃、7 天解散） */
export function moraleOfUnpaid(days: number, a: { lowDays: number; brokenDays: number; disbandDays: number }): Morale | 'disband' {
  if (days >= a.disbandDays) return 'disband';
  if (days >= a.brokenDays) return 'broken';
  if (days >= a.lowDays) return 'low';
  return 'normal';
}

/**
 * 一段时间的补给消耗（8.3，每兵力点每天）：交战或远征按 war 档，否则 peace 档。弹药单位是“发”。
 * 返回燃料棒（根）和弹药（发），都是小数，调用方累计后取整扣物资。
 */
export function supplyConsumption(strength: number, dtS: number, war: boolean, c: { peace: { fuel: number; ammo: number }; war: { fuel: number; ammo: number } }): { fuel: number; ammo: number } {
  const r = war ? c.war : c.peace;
  const days = dtS / 86_400;
  return { fuel: strength * r.fuel * days, ammo: strength * r.ammo * days };
}

/** NPC 装配包的价值 = 船体基准价 × 0.8（《经济与产业设计》11.3；规格没有装配包物品，任务 8 按游戏币折算，见报告） */
export const NPC_PACK_RATIO = 0.8;

/** 船坞招募（9.4）：招募费 = 船体基准价 × feeRate（四舍五入到整币） */
export function recruitFeeOf(hullBasePrice: number, feeRate: number): number {
  return Math.round(hullBasePrice * feeRate);
}
/** NPC 装配包折算的游戏币 = 船体基准价 × NPC_PACK_RATIO（整币） */
export function npcPackPriceOf(hullBasePrice: number): number {
  return Math.round(hullBasePrice * NPC_PACK_RATIO);
}
/** 船坞招募用时（秒）= 船体制造时间 × timeRatio × 艘数（至少 1 s） */
export function recruitTimeSOf(buildTimeS: number, count: number, timeRatio: number): number {
  return Math.max(1, Math.round(buildTimeS * timeRatio * count));
}

/** 军饷（9.4，工程决定 7）：每天 = (船体 + 装配包)基准价合计 × dailyRate × (1 + scalePerPlanet × max(0, 星球数 − scaleFrom))，四舍五入到整币 */
export function wagesPerDayOf(baseValue: number, planets: number, w: { dailyRate: number; scalePerPlanet: number; scaleFrom: number }): number {
  return Math.round(baseValue * w.dailyRate * (1 + w.scalePerPlanet * Math.max(0, planets - w.scaleFrom)));
}

/** 指挥座舰被毁时的命运（8.5）：r ∈ [0, 1) 落在阵亡、被俘、逃脱三段里 */
export function commanderFateOf(r: number, c: { killed: number; captured: number; escaped: number }): 'killed' | 'captured' | 'escaped' {
  if (r < c.killed) return 'killed';
  if (r < c.killed + c.captured) return 'captured';
  return 'escaped';
}

/** 劝降成功率（工程决定 11，暂定）= max(min, base − perLevel × 等级) */
export function persuadeChanceOf(level: number, p: { base: number; perLevel: number; min: number }): number {
  return Math.max(p.min, p.base - p.perLevel * level);
}

/**
 * 补给的伤害倍率写成舰船属性修正器（实时模拟：追加到舰船的 skillMods，refreshFitted 后仍然生效）。
 * 倍率为 1 时返回空数组。
 */
export function supplyDamageModifiers(damage: number): { attr: string; op: 'pct'; value: number }[] {
  if (Math.abs(damage - 1) < 1e-9) return [];
  return (['S', 'M', 'U', 'L', 'XL', 'XXL'] as const).map((s) => ({ attr: `weaponDamage:${s}`, op: 'pct' as const, value: (damage - 1) * 100 }));
}

/** 维修类模块参数按补给倍率缩放（实时模拟的自身 / 远程维修量；倍率为 1 原样返回） */
export function scaleRepairParams<T extends Record<string, number>>(params: T, k: number): T {
  if (k === 1) return params;
  const out = { ...params } as Record<string, number>;
  for (const key of ['shieldRepair', 'armorRepair', 'hullRepair', 'structureRepair']) if (out[key] != null) out[key] *= k;
  return out as T;
}
