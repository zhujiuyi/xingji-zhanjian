import type { ConfigPack } from '@xj/shared/config/types';
import { alive, buildSquad, resolveRound, ROUND_S, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { mulberry32 } from '@xj/shared/world/systemLayout';

/** 同一战役和轮号在开服补算、GM 模拟及复验中使用同一随机流。 */
export function battleRoundRng(seed: number, round: number): () => number {
  return mulberry32(seed * 1009 + round);
}

/** 按原编成配比缩放，并把余量按最大余数分配，保证总舰数。 */
export function scaleBattleFormation(formation: readonly { typeKey: string; count: number }[], size: number) {
  const original = formation.reduce((sum, wing) => sum + wing.count, 0);
  if (original === 0) return [];
  const shares = formation.map((wing, order) => ({
    typeKey: wing.typeKey, count: Math.floor(wing.count * size / original),
    remainder: wing.count * size % original, order,
  }));
  const remaining = size - shares.reduce((sum, wing) => sum + wing.count, 0);
  const ranked = [...shares].sort((a, b) => b.remainder - a.remainder || a.order - b.order);
  for (const wing of ranked.slice(0, remaining)) wing.count++;
  return shares.filter((wing) => wing.count > 0).map(({ typeKey, count }) => ({ typeKey, count }));
}

/** 离线跑若干局数值结算（第一方为玩家舰队，第二方按 NPC 处理，双方死战），用于标定和压测（GM battle-sim）。 */
export function simulateBattles(pack: ConfigPack, a: [string, number], b: [string, number], games: number): { winRate: number; aliveA: number; aliveB: number; seconds: number } {
  let wins = 0;
  let aliveA = 0;
  let aliveB = 0;
  let secs = 0;
  for (let g = 0; g < games; g++) {
    const force = (fleetId: number | null, ownerId: number | null): BForce => ({ fleetId, ownerId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
    const side = (t: [string, number], fleetId: number | null, ownerId: number | null): BSide => {
      const sq = buildSquad(pack, { id: fleetId ?? -1, fleetId, ownerId, typeKey: t[0], count: t[1] });
      if (!sq) throw new Error(`舰型 ${t[0]} 没有标准装配`);
      return { label: '', forces: [force(fleetId, ownerId)], squads: [sq], waves: [] };
    };
    const st: BState = { round: 0, sides: [side(a, 1, 1), side(b, null, null)], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
    while (st.round < 360 && !resolveRound(st, battleRoundRng(g + 1, st.round), g + 1)) { /* 推进下一轮 */ }
    if (st.ended?.winner === 'a') wins++;
    aliveA += alive(st.sides[0].squads[0]);
    aliveB += alive(st.sides[1].squads[0]);
    secs += st.finishedAt ?? st.round * ROUND_S;
  }
  return { winRate: wins / games, aliveA: aliveA / games, aliveB: aliveB / games, seconds: secs / games };
}
