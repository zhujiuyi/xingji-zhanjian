import type { SecurityBand } from '../world/starMap';

/** 《成长探索与PvE设计》4.5，系数同时作用于赏金与掉落数量。 */
export function threatRewardMultiplier(band: SecurityBand, rift = false): number {
  return rift ? 1.8 : band === 'null' ? 1.5 : band === 'low' ? 1.2 : 1;
}

/** NPC 雇主与亲自参战的玩家同权；用最大余数法分足每一个整币。 */
export function splitThreatBounty(
  base: number, multiplier: number,
  contributions: readonly { charId: number; damage: number; repair?: number }[],
): { charId: number; amount: number }[] {
  const weights = new Map<number, number>();
  for (const c of contributions) {
    const weight = Math.max(0, c.damage) + Math.max(0, c.repair ?? 0);
    if (c.charId > 0 && Number.isFinite(weight) && weight > 0) weights.set(c.charId, (weights.get(c.charId) ?? 0) + weight);
  }
  const total = Math.max(0, Math.round(base * multiplier));
  if (!total || !weights.size) return [];
  const sum = [...weights.values()].reduce((a, b) => a + b, 0);
  const shares = [...weights].map(([charId, weight]) => {
    const exact = total * weight / sum;
    return { charId, amount: Math.floor(exact), remainder: exact % 1 };
  }).sort((a, b) => b.remainder - a.remainder || a.charId - b.charId);
  const left = total - shares.reduce((n, s) => n + s.amount, 0);
  for (let i = 0; i < left; i++) shares[i].amount++;
  return shares.filter((s) => s.amount > 0).map(({ charId, amount }) => ({ charId, amount }));
}
