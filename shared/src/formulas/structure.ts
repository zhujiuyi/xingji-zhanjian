import type { StructureConstants, StructureTypeDef, TurretSpec } from '../config/types';
import type { LayerHp } from './combat';

/**
 * 玩家建筑的公式（M5 任务 8；《经济与产业设计》4.9；《舰船装配与战斗设计》9.3、9.6；M5 计划工程决定 12、13）。
 * 服务器和客户端共用（部署读条预览、燃料剩余时间、炮台射程）。时间一律毫秒或秒，按函数名注明。
 */

/** 玩家空间站在空间站表里的编号 = 61,000,000 + 建筑编号（工程决定 13） */
export const PLAYER_STATION_ID_BASE = 61_000_000;
/** 建筑在实时模拟里的实体编号 = 2e12 + 建筑编号（工程决定 13） */
export const STRUCTURE_ENTITY_ID_BASE = 2e12;
/** 炮台开火周期（s，规格只给 DPS；每 5 s 结算一次 = DPS × 5） */
export const TURRET_CYCLE_S = 5;
/** 炮台伤害类型（规格写“随星球所属势力的主路线”，主路线还没有统一的伤害表，暂按动能、热能各半） */
export const TURRET_DAMAGE = { kin: 0.5, therm: 0.5, exp: 0, cor: 0 } as const;
/** 被攻击标记保持多久（s）：最近这么久内受过伤害就显示“被攻击” */
export const UNDER_ATTACK_S = 60;

export const playerStationIdOf = (structureId: number): number => PLAYER_STATION_ID_BASE + structureId;
export const structureEntityIdOf = (structureId: number): number => STRUCTURE_ENTITY_ID_BASE + structureId;
/** 空间站编号 → 建筑编号；不是玩家空间站返回 null */
export const structureIdOfStation = (stationId: number): number | null =>
  stationId > PLAYER_STATION_ID_BASE && stationId < PLAYER_STATION_ID_BASE + 1e9 ? stationId - PLAYER_STATION_ID_BASE : null;

/** 是否空间站类（有停靠功能，登记进空间站表） */
export const isStationType = (t: Pick<StructureTypeDef, 'functions'>): boolean => t.functions.includes('dock');

/** 部署时间（s）= 部署时间 × (1 − 每级减少 × 部署工程等级)，最少 1 s */
export function structureDeployTimeS(t: Pick<StructureTypeDef, 'deployTimeS'>, k: Pick<StructureConstants, 'deploySkillReduction'>, skillLevel: number): number {
  return Math.max(1, Math.round(t.deployTimeS * Math.max(0, 1 - k.deploySkillReduction * Math.max(0, skillLevel))));
}

/** 拆除读条（s）= 部署时间（基础值）× 比例（0.5） */
export function structureUnanchorTimeS(t: Pick<StructureTypeDef, 'deployTimeS'>, k: Pick<StructureConstants, 'unanchorTimeRatio'>): number {
  return Math.max(1, Math.round(t.deployTimeS * k.unanchorTimeRatio));
}

/** 满血量（正常值） */
export const structureFullHp = (t: Pick<StructureTypeDef, 'hp'>): LayerHp => ({ shield: t.hp.shield, armor: t.hp.armor, structure: t.hp.structure });

/** 血量乘一个比例（部署中 50%；部署完成后按比例放大） */
export const scaleHp = (hp: LayerHp, k: number): LayerHp => ({ shield: hp.shield * k, armor: hp.armor * k, structure: hp.structure * k });

/** 某种安放位置的设施位个数：星球 3、卫星 1 */
export const slotCountOf = (moon: boolean, k: Pick<StructureConstants, 'slotsPerPlanet' | 'slotsPerMoon'>): number => (moon ? k.slotsPerMoon : k.slotsPerPlanet);

// —— 燃料 ——

/**
 * 燃料状态：燃料仓里的整根燃料棒 + 已燃烧还没扣掉的小数余量（单位 1/60 根，整数）。
 * 数据库 structure.fuel_frac 存“余量根数”（frac60 ÷ 60）；读回时 round(fuel_frac × 60)。
 */
export interface FuelState {
  fuel: number;
  frac60: number;
  /** 结算到的时刻（UTC 毫秒） */
  settledAt: number;
}

export const fracToDb = (frac60: number): number => frac60 / 60;
export const fracFromDb = (v: number): number => Math.round(Number(v) * 60);

/**
 * 燃烧燃料（工程决定 12）：每 tickMs（60 s）一次，每次按小时耗量折算扣 perHour ÷ 60 根（记小数余量）。
 * 只结算到 now 之前完整的 tick；燃料棒烧完的那个 tick 记为断油时刻 emptyAt（之后不再结算，settledAt 停在 emptyAt）。
 * 纯函数、闭式计算：同一个 now 重复调用结果不变（幂等），分多次调用与一次调用结果相同。
 */
export function burnFuel(s: FuelState, perHour: number, now: number, tickMs: number): FuelState & { emptyAt: number | null } {
  const n = Math.floor((now - s.settledAt) / tickMs);
  if (n <= 0) return { ...s, emptyAt: null };
  if (s.fuel <= 0) return { fuel: 0, frac60: 0, settledAt: s.settledAt, emptyAt: s.settledAt };
  if (!(perHour > 0)) return { ...s, settledAt: s.settledAt + n * tickMs, emptyAt: null };
  const need60 = s.fuel * 60 - s.frac60;
  const k = Math.ceil(need60 / perHour);
  if (k <= n) {
    const at = s.settledAt + k * tickMs;
    return { fuel: 0, frac60: 0, settledAt: at, emptyAt: at };
  }
  const total = s.frac60 + n * perHour;
  const whole = Math.floor(total / 60);
  return { fuel: s.fuel - whole, frac60: total - whole * 60, settledAt: s.settledAt + n * tickMs, emptyAt: null };
}

/** 按当前耗量还能烧多少小时 */
export function fuelHoursLeft(fuel: number, frac60: number, perHour: number): number {
  if (!(perHour > 0)) return fuel > 0 ? Infinity : 0;
  return Math.max(0, fuel * 60 - frac60) / (60 * perHour);
}

// —— 采矿设施 ——

/**
 * 采矿设施一段时间的产出（单位数）：每满 1 小时 m3PerHour，换算成矿石单位（向下取整），
 * 不超过仓库剩余容量（满了停）。返回结算的整小时数和单位数。
 */
export function miningOutput(fromMs: number, untilMs: number, m3PerHour: number, oreVolume: number, freeM3: number): { hours: number; units: number } {
  const hours = Math.max(0, Math.floor((untilMs - fromMs) / 3_600_000));
  const m3 = Math.max(0, Math.min(hours * m3PerHour, freeM3));
  return { hours, units: Math.floor(m3 / oreVolume + 1e-9) };
}

// —— 炮台 ——

/** 炮台最远有效射程 = 最佳 + 2 × 衰减（命中率降到 0） */
export const turretMaxRange = (t: Pick<TurretSpec, 'optimalM' | 'falloffM'>): number => t.optimalM + 2 * t.falloffM;

/** 炮台一个周期打到一个目标上的伤害系数（DPS × 周期 ÷ 同时攻击的目标数） */
export const turretVolley = (t: Pick<TurretSpec, 'dps'>, targets: number): number => (t.dps * TURRET_CYCLE_S) / Math.max(1, targets);

/**
 * 炮台选目标的分数（《舰船装配与战斗设计》9.3、6.5 的简化版）：
 * W优先（重型“先打大船”按信号半径，防空“先打小船”按信号半径倒数）× W击杀（1 + 已损血量比例）× 预计命中率。
 */
export function turretTargetScore(kind: 'heavy' | 'aa', targetSig: number, hpFrac: number, hitChance: number): number {
  const wPrio = kind === 'heavy' ? Math.max(1, targetSig) : 1 / Math.max(1, targetSig);
  return wPrio * (1 + (1 - Math.max(0, Math.min(1, hpFrac)))) * hitChance;
}
