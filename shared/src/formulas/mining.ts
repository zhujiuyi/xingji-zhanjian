import type { ModuleType, ShipType } from '../config/types';

/** 「采矿学」每级采集产量 +5%（《成长、探索与 PvE 设计》1.3；M2 工程决定 1 统一按 3 级）。 */
export const MINING_SKILL_PER_LEVEL = 0.05;

/** 舰体采集产量加成的属性名（`ShipType.bonuses` 里 `attr: 'harvestYield'`、`op: 'pct'`）。 */
export const HARVEST_YIELD_ATTR = 'harvestYield';

/**
 * 采矿器每循环产量（m³，M2 工程决定 7）：
 * `harvest.m3` ×（1 + 舰体固有加成）×（1 + 舰体每级加成 × 等级）×（1 + 采矿学 5% × 等级）。
 * 舰体加成写在 `bonuses` 里：带 perLevel 的是每级加成，不带的是固有加成；同类多条逐条相乘。
 * 舰体加成按驾驶技能等级，采矿学另计。旧模拟/测试可只传一个等效等级。
 */
export function minerYieldM3(module: ModuleType, ship: ShipType, pilotLevel: number, miningLevel = pilotLevel): number {
  if (!module.harvest) return 0;
  let k = 1;
  for (const b of ship.bonuses) {
    if (b.attr !== HARVEST_YIELD_ATTR || b.op !== 'pct') continue;
    k *= 1 + (b.perLevel ? b.value * pilotLevel : b.value) / 100;
  }
  return module.harvest.m3 * k * (1 + MINING_SKILL_PER_LEVEL * miningLevel);
}

/**
 * 一个循环换算成单位数（工程决定 7）：⌊(本循环 m³ + 余数) ÷ 矿石体积⌋，不足 1 单位的余数留到下一循环。
 * 再受 limit（小行星剩余、舱位能装下的单位数）限制；余数始终只保留不足 1 单位的部分。
 */
export function harvestUnits(m3: number, carry: number, oreVolume: number, limit = Infinity): { units: number; carry: number } {
  const total = m3 + carry;
  const whole = Math.floor(total / oreVolume + 1e-9);
  const rest = Math.max(0, total - whole * oreVolume);
  return { units: Math.max(0, Math.min(whole, Math.floor(limit))), carry: rest };
}
