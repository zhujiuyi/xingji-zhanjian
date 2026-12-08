import type { ConfigPack } from '../config/types';
import { fittingStats, slotsFromModules } from './fitting';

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
}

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
    const slots = slotsFromModules(ship, pack.fittings[fit].modules, pack);
    const st = fittingStats(ship, slots, pack, 3);
    let range = 0;
    for (const k of pack.fittings[fit].modules) {
      const mod = pack.modules[k];
      if (mod?.damage) range = Math.max(range, mod.missile ? mod.missile.speed * mod.missile.flightTime : (mod.optimal ?? 0) + (mod.falloff ?? 0));
    }
    r = {
      fitting: fit,
      shield: st.attrs.shieldHp,
      armor: st.attrs.armorHp,
      hull: st.attrs.structureHp,
      ehp: st.ehp,
      dps: st.dps,
      maxSpeed: st.attrs.maxSpeed,
      signature: st.attrs.signature,
      range,
    };
  }
  m.set(typeKey, r);
  return r;
}
