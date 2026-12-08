import type { DefenseDevConfig, PlanetDevConfig } from '@xj/shared/config/types';
import type { DefenseStatsView, DevDirection, DevLevels, PlanetDevCost } from '@xj/shared/territory/types';
import { DEV_DIRECTIONS } from '@xj/shared/territory/types';
import type { StarMap } from '@xj/shared/world/starMap';

/**
 * 星球开发的纯计算（M5 任务 10）：投入与建设时间（10.1）、维持物资（10.2）、人口税收的按小时折算、产业 / 科研加成（拍板 5）、
 * 防御数值（《舰船装配与战斗设计》9.1 × 星球系数，《宇宙结构与社交设计》3.2）。只在服务器用；客户端读 PlanetDevView 里算好的值。
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** 比例去掉浮点尾巴（6 位小数） */
const r6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** 建设时间（秒）= buildTimeS × (1 − 每级缩短 × 领地治理等级)，四舍五入到秒，不低于 0 */
export function devBuildTimeS(pd: PlanetDevConfig, targetLevel: number, governanceLevel: number): number {
  const row = pd.levels[targetLevel - 1];
  return Math.max(0, Math.round(row.buildTimeS * Math.max(0, 1 - pd.governanceTimeReduction * Math.max(0, governanceLevel))));
}

/** 下一级（target = 当前 + 1）的投入；已到上限为 null */
export function devCostOf(pd: PlanetDevConfig, dir: DevDirection, current: number, cap: number, governanceLevel: number): PlanetDevCost | null {
  const target = current + 1;
  if (target > cap || target > pd.levels.length) return null;
  const row = pd.levels[target - 1];
  return {
    targetLevel: target,
    specialItem: pd.specialItem[dir],
    specialQty: row.specialQty,
    midQty: row.midQty,
    coins: row.coins,
    buildTimeS: devBuildTimeS(pd, target, governanceLevel),
  };
}

/** 某方向每天的维持物资 = 每级量 × 当前等级 */
export function upkeepOf(pd: PlanetDevConfig, dir: DevDirection, level: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (level <= 0) return out;
  for (const [k, n] of Object.entries(pd.upkeepPerLevel[dir])) out[k] = n * level;
  return out;
}

/** 人口税收日额（按当前等级取总额；0 级为 0） */
export function popTaxPerDay(pd: PlanetDevConfig, level: number): number {
  return level > 0 ? (pd.popTaxPerDay[Math.min(level, pd.popTaxPerDay.length) - 1] ?? 0) : 0;
}

/**
 * 整点区间 [fromH, toH)（UTC 毫秒，都是整点）里按日额 ÷ 24 应发的税收。按绝对小时序号累计取整，
 * 任意切分区间求和都等于整段的值（24 小时正好一个日额），重复结算不会多发或少发。
 */
export function taxForHours(perDay: number, fromH: number, toH: number): number {
  if (perDay <= 0 || toH <= fromH) return 0;
  const a = Math.round(fromH / HOUR_MS);
  const b = Math.round(toH / HOUR_MS);
  return Math.floor((perDay * b) / 24) - Math.floor((perDay * a) / 24);
}

/** 产业加成（拍板 5：本星球殖民地、本星球及卫星上的玩家建筑）：殖民地开采 +、制造时间 −、精炼产率 +（绝对值） */
export function industryBonusOf(pd: PlanetDevConfig, level: number): { colonyYield: number; manufactureTime: number; refineYield: number } {
  const l = Math.max(0, level);
  return { colonyYield: r6(l * pd.industry.colonyYield), manufactureTime: r6(l * pd.industry.manufactureTime), refineYield: r6(l * pd.industry.refineYield) };
}

/** 科研加成（拍板 5）：研究 / 发明 / 逆向时间 −、发明成功率 +（绝对值） */
export function researchBonusOf(pd: PlanetDevConfig, level: number): { researchTime: number; inventionChance: number } {
  const l = Math.max(0, level);
  return { researchTime: r6(l * pd.research.researchTime), inventionChance: r6(l * pd.research.inventionChance) };
}

/** 防御的区域口径（3.2）：首都星系、其他核心星系、封地区、无主区；新手星系和万象星域不计算（null） */
export type DefenseZone = 'capital' | 'core' | 'fief' | 'wild';
export function defenseZoneOf(map: StarMap, systemId: number): DefenseZone | null {
  const s = map.systems[systemId];
  const zone = map.regions[s.regionId].zone;
  if (s.isNewbie || zone === 'wanxiang') return null;
  if (zone === 'core') return s.isCapital ? 'capital' : 'core';
  if (zone === 'fief') return 'fief';
  return 'wild';
}

/** 星球系数 = 防御基础值 ÷ 100 × 区域系数；新手星系、万象星域不可攻占，记 0 */
export function planetCoefOf(map: StarMap, dd: DefenseDevConfig, planetId: number): number {
  const p = map.planets[planetId];
  const z = defenseZoneOf(map, p.systemId);
  return z ? r6((p.defenseBase / 100) * dd.zoneCoef[z]) : 0;
}

/**
 * 防御数值（M5 只计算和显示）：护盾 EHP、驻守上限乘星球系数（取整），炮台数乘系数后向下取整；
 * 占领时长不乘系数，核心区 +captureExtraS.core、首都星系 +captureExtraS.capital。
 */
export function defenseStatsOf(map: StarMap, dd: DefenseDevConfig, planetId: number, level: number): DefenseStatsView {
  const coef = planetCoefOf(map, dd, planetId);
  const row = dd.rows[Math.max(0, Math.min(level, dd.rows.length - 1))];
  const z = defenseZoneOf(map, map.planets[planetId].systemId);
  const extra = z === 'capital' ? dd.captureExtraS.capital : z === 'core' ? dd.captureExtraS.core : 0;
  return {
    planetCoef: coef,
    shieldEhp: Math.round(row.shieldEhp * coef),
    heavyTurrets: Math.floor(row.heavyTurrets * coef + 1e-9),
    aaTurrets: Math.floor(row.aaTurrets * coef + 1e-9),
    garrisonCap: Math.round(row.garrisonCap * coef),
    captureTimeS: row.captureTimeS + extra,
  };
}

/** 有效等级：该方向缺维持物资（连续缺货天数 > 0）时产出暂停，按 0 级计 */
export function effectiveLevels(levels: DevLevels, short: DevLevels): DevLevels {
  const out = { pop: 0, ind: 0, res: 0, def: 0 } as DevLevels;
  for (const d of DEV_DIRECTIONS) out[d] = short[d] > 0 ? 0 : levels[d];
  return out;
}
