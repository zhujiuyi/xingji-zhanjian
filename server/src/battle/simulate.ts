import type { ConfigPack } from '@xj/shared/config/types';
import { alive, buildSquad, resolveRound, ROUND_S, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';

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
    let s = g + 1;
    const rand = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
    while (!resolveRound(st, rand) && st.round < 360);
    if (st.ended?.winner === 'a') wins++;
    aliveA += alive(st.sides[0].squads[0]);
    aliveB += alive(st.sides[1].squads[0]);
    secs += st.round * ROUND_S;
  }
  return { winRate: wins / games, aliveA: aliveA / games, aliveB: aliveB / games, seconds: secs / games };
}
