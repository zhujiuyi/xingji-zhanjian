import { buildSquad, resolveRound, type BForce, type BSquad, type BState } from '@xj/shared/formulas/battle';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { SUBCRAFT_MOTION } from '@xj/shared/formulas/aircraft';
import { add, dist, scale, sub, v3 } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { configureNpcCraft, craftView, directNpcCraft, snapshotBattleSubcraft } from '../src/space/craft';
import { makeSystem, offset, origin, pack, run } from './helpers';

const force = (fleetId: number): BForce => ({
  fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0,
  retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false,
});
const hull = (id: number, key: string, x: number) => {
  const squad = buildSquad(pack, { id, fleetId: id, ownerId: id, typeKey: key, count: 1 })!;
  squad.position = squad.ships[0].position = v3(x);
  return squad;
};
const battle = (carrier: BSquad, enemy: BSquad): BState => ({
  startDistance: 12_000, round: 0, sides: [
    { label: '', forces: [force(carrier.fleetId!)], squads: [carrier], waves: [] },
    { label: '', forces: [force(enemy.fleetId!)], squads: [enemy], waves: [] },
  ],
  events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
});
const unit = (state: BState, side: 0 | 1): NumericCombatant => ({
  squad: state.sides[side].squads[0], side, force: state.sides[side].forces[0], count: 1, crew: 1, elite: 0,
});

it('returns a known numeric subcraft group toward its parent while jammed and covers the distance again before attacking', () => {
  const carrier = hull(1, 'qianliya', 0);
  const enemy = hull(2, 'long_ji', 12_000);
  carrier.hatched = 8;
  carrier.engagement = { energy: carrier.tactics!.attrs.energyMax, due: [], activeUntil: [], jamUntil: 14,
    subcraft: { position: v3(11_200), ready: 0 } };
  const st = battle(carrier, enemy);
  const groups: [NumericCombatant[], NumericCombatant[]] = [[unit(st, 0)], [unit(st, 1)]];
  const damageTimes: number[] = [];
  const tick = (at: number) => advanceEngagement(st, groups, at, () => 0,
    (source, target, damage) => {
      if (source.squad.id === carrier.id && target.squad.id === enemy.id && damage.cor > 0) damageTimes.push(at);
    }, at === 1);

  tick(1);
  expect(carrier.engagement.subcraft!.position.x).toBeLessThan(11_200);
  for (let at = 2; at <= 14; at++) tick(at);
  expect(carrier.hatched).toBe(8);
  expect(damageTimes).toEqual([]);
  expect(carrier.engagement.subcraft!.velocity).toBeDefined();
  for (let at = 15; at <= 80 && !damageTimes.length; at++) tick(at);
  expect(damageTimes[0]).toBeGreaterThan(14);
});

it('seeds the return from live observed subcraft and carries that position into the next numeric round', () => {
  const sys = makeSystem(() => 0);
  const mother = sys.spawnShip({ shipType: 'qianliya', modules: [], side: 'player', owner: 1, isPlayerShip: false, pos: origin() });
  const foe = sys.spawnShip({ shipType: 'tianguang', modules: [], side: 'rival', owner: 2, isPlayerShip: false, pos: offset(12_000) });
  configureNpcCraft(pack, mother, {});
  for (let i = 0; i < 82; i++) {
    directNpcCraft(sys, mother, foe);
    run(sys, 1);
  }
  const observed = snapshotBattleSubcraft(sys, mother, mother.pos)!;
  const known = craftView(sys, mother, [], 0).active.filter(c => c.typeKey === 'subcraft');
  expect(known.reduce((count, c) => count + c.count, 0)).toBe(8);
  expect(observed.groups.every(g => g.order === 'attacking' && g.position.x > 5_000)).toBe(true);
  const observedCenter = scale(observed.groups.reduce((center, g) => add(center, scale(g.position, g.quantity)), v3()), 1 / 8);

  const carrier = hull(1, 'qianliya', 0);
  const enemy = hull(2, 'tianguang', sub(foe.pos, mother.pos).x);
  enemy.tactics!.modules = [];
  carrier.tactics!.modules = carrier.tactics!.modules.filter(m => m.family !== 'missile');
  carrier.hatched = 8;
  carrier.ships[0].observedSubcraft = { at: 0, state: observed };
  carrier.engagement = { energy: carrier.tactics!.attrs.energyMax, due: [], activeUntil: [], linkUntil: 16 };
  enemy.engagement = { energy: enemy.tactics!.attrs.energyMax, due: [], activeUntil: [], siegeReady: 0 };
  const st = battle(carrier, enemy);
  resolveRound(st, () => 0);
  expect(enemy.taken).toBe(0);
  const returned = carrier.engagement.subcraft?.position;
  expect(returned).toBeDefined();
  expect(dist(returned!, carrier.position!)).toBeLessThan(dist(observedCenter, v3()));
  expect(dist(returned!, observedCenter)).toBeLessThanOrEqual(10 * SUBCRAFT_MOTION.maxSpeed);

  const saved = JSON.parse(JSON.stringify(st)) as BState;
  const [restoredCarrier] = saved.sides[0].squads;
  const [restoredEnemy] = saved.sides[1].squads;
  expect(restoredCarrier.engagement?.subcraft?.position).toEqual(returned);
  resolveRound(saved, () => 0);
  expect(restoredCarrier.hatched).toBe(8);
  expect(restoredEnemy.taken).toBe(0);
  for (let i = 0; i < 4 && restoredEnemy.taken === 0; i++) resolveRound(saved, () => 0);
  expect(restoredEnemy.taken).toBeGreaterThan(0);
});
