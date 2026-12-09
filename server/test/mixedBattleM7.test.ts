import { expect, it } from 'vitest';
import { buildSquad, resolveRound, ROUND_S, type BForce, type BSide, type BState } from '@xj/shared/formulas/battle';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { makeSystem, offset, pack, seededRng } from './helpers';

interface Wing { typeKey: string; count: number }
interface Outcome { winner: number; seconds: number; valueLost: [number, number] }

const FLEET_SIZE = 50;
const SEEDS = [1, 2, 3];

/** 按配置配比放大，中队余数按固定次序分配，确保每方恰好 50 艘。 */
function fleetOf(formation: Wing[]): Wing[] {
  const original = formation.reduce((sum, wing) => sum + wing.count, 0);
  const shares = formation.map((wing, order) => ({
    typeKey: wing.typeKey, count: Math.floor(wing.count * FLEET_SIZE / original),
    remainder: wing.count * FLEET_SIZE % original, order,
  }));
  const unassigned = FLEET_SIZE - shares.reduce((sum, wing) => sum + wing.count, 0);
  for (const wing of [...shares].sort((a, b) => b.remainder - a.remainder || a.order - b.order).slice(0, unassigned)) wing.count++;
  return shares;
}

function numeric(mix: [Wing[], Wing[]], seed: number): Outcome {
  let squadId = 1;
  const side = (wings: Wing[], fleetId: number): BSide => {
    const force: BForce = { fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0,
      retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false };
    const squads = wings.filter((wing) => wing.count > 0).map((wing) => buildSquad(pack, {
      id: squadId++, fleetId, ownerId: fleetId, typeKey: wing.typeKey, count: wing.count,
    })!);
    return { label: '', forces: [force], squads, waves: [] };
  };
  const state: BState = { round: 0, sides: [side(mix[0], 1), side(mix[1], 2)], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
  let stateOfRng = seed;
  const rng = () => (stateOfRng = (stateOfRng * 1103515245 + 12345) % 2147483648) / 2147483648;
  while (state.round < 120 && !resolveRound(state, rng)) { /* 模拟下一轮 */ }
  const valueLost = (index: 0 | 1) => state.sides[index].squads.reduce((sum, squad) =>
    sum + (squad.startCount - squad.ships.length) * pack.ships[squad.typeKey].basePrice, 0);
  return { winner: state.ended?.winner === 'a' ? 0 : state.ended?.winner === 'b' ? 1 : -1,
    seconds: state.round * ROUND_S, valueLost: [valueLost(0), valueLost(1)] };
}

function realtime(mix: [Wing[], Wing[]], seed: number): Outcome {
  const sys = makeSystem(seededRng(seed));
  const wings = mix.flat();
  const range = wings.reduce((sum, wing) => sum + (hullCombatOf(pack, wing.typeKey)?.range ?? 0), 0) / wings.length;
  const gap = Math.max(5_000, Math.min(40_000, range));
  const sides = mix.map((formation, side) => formation.flatMap((wing, j) => {
    if (!wing.count) return [];
    const squad = sys.ai.createSquadron(sys, {
      name: wing.typeKey, owner: side + 1, side: side === 0 ? 'player' : 'rival',
      fitting: hullCombatOf(pack, wing.typeKey)!.fitting, count: wing.count, skillLevel: 3,
      pos: offset((side * 2 - 1) * gap / 2, 0, (j - formation.length / 2) * 3_000),
    });
    return squad.shipIds.map((id) => ({ id, value: pack.ships[wing.typeKey].basePrice }));
  }));
  let elapsed = 0;
  let firstDamage: number | null = null;
  const living = (index: number) => sides[index].some(({ id }) => sys.ship(id));
  for (; elapsed < 1_200; elapsed++) {
    const step = sys.step(1);
    if (firstDamage == null && step.combat.some((event) => (event.kind === 'fire' || event.kind === 'missileHit') && event.dmg > 0)) firstDamage = elapsed;
    if (!living(0) || !living(1)) break;
  }
  const valueLost = (index: number) => sides[index].reduce((sum, { id, value }) => sum + (sys.ship(id) ? 0 : value), 0);
  return { winner: living(0) === living(1) ? -1 : living(0) ? 0 : 1,
    seconds: elapsed + 1 - (firstDamage ?? 0), valueLost: [valueLost(0), valueLost(1)] };
}

it('resolves exactly 50 vs 50 mixed fleets in five to ten minutes in both modes', () => {
  const formations = pack.npcArmy.formations;
  const mix: [Wing[], Wing[]] = [fleetOf(formations.xuanqiong.standard), fleetOf(formations.yaoguang.standard)];
  expect(mix.map((side) => side.reduce((sum, wing) => sum + wing.count, 0))).toEqual([50, 50]);
  const paired = SEEDS.map((seed) => ({ numeric: numeric(mix, seed), realtime: realtime(mix, seed) }));
  for (const { numeric: offline, realtime: live } of paired) {
    expect(offline.seconds).toBeGreaterThanOrEqual(300);
    expect(offline.seconds).toBeLessThanOrEqual(600);
    expect(live.seconds).toBeGreaterThanOrEqual(300);
    expect(live.seconds).toBeLessThanOrEqual(600);
  }
  const agreement = paired.filter(({ numeric: offline, realtime: live }) => offline.winner >= 0 && offline.winner === live.winner).length / paired.length;
  expect(agreement).toBeGreaterThanOrEqual(0.9);
  const mean = (mode: 'numeric' | 'realtime', select: (outcome: Outcome) => number) => paired.reduce((sum, result) => sum + select(result[mode]), 0) / paired.length;
  const share = ({ valueLost: [a, b] }: Outcome) => a / (a + b);
  expect(Math.abs(mean('numeric', share) - mean('realtime', share))).toBeLessThanOrEqual(0.15);
  const liveSeconds = mean('realtime', ({ seconds }) => seconds);
  expect(Math.abs(mean('numeric', ({ seconds }) => seconds) - liveSeconds) / liveSeconds).toBeLessThanOrEqual(0.25);
});
