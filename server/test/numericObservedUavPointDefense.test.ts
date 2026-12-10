import { buildEmplacement, buildSquad, type BForce, type BSquad, type BState } from '@xj/shared/formulas/battle';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { sub, v3 } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { configureNpcCraft, craftView, directNpcCraft, liveBattleCraft, restoreBattleAircraft, snapshotBattleAircraft } from '../src/space/craft';
import { makeSystem, offset, origin, pack } from './helpers';

it('applies the native point-defense pulse to individually observed UAVs without refunding kills', () => {
  const towerKey = 'deploy_point_defense';
  const sys = makeSystem();
  const nativeFort = sys.spawnShip({ shipType: 'jianbi', modules: [], side: 'player', owner: 1, pos: origin(), isPlayerShip: false, skillLevel: 3 });
  const carrier = (x: number, y = 0) => sys.spawnShip({
    shipType: 'na_03', modules: [], side: 'rival', owner: 2, pos: offset(x, y), isPlayerShip: false, skillLevel: 3,
  });
  const near = carrier(10_000);
  const damaged = carrier(9_000, 500);
  const distant = carrier(18_000);
  configureNpcCraft(pack, nativeFort, { [towerKey]: 1 });
  directNpcCraft(sys, nativeFort, near);
  const tower = liveBattleCraft(sys, [nativeFort.id])[0];
  const armedAt = Math.ceil(tower.armingS);
  const battleOrigin = tower.position;
  while (sys.time < armedAt - 2) sys.step(1);
  for (const parent of [near, damaged, distant]) {
    configureNpcCraft(pack, parent, { na_u1: 1, ...(parent === near ? { na_u2: 1 } : {}) });
    directNpcCraft(sys, parent, nativeFort);
  }
  directNpcCraft(sys, near, nativeFort);
  sys.step(1);
  const wounded = craftView(sys, damaged, [], 0).active.find((flight) => flight.typeKey === 'na_u1')!;
  sys.ship(wounded.id)!.hp = { shield: 0, armor: 0, structure: 35 };
  const snapshot = (parent: typeof near) => snapshotBattleAircraft(sys, parent, battleOrigin)!;
  const observed = [near, damaged, distant].map(snapshot);
  expect(observed[0].flights.map((flight) => [flight.typeKey, flight.pointDefenseSignature])).toEqual([['na_u1', 40], ['na_u2', 75]]);
  expect(observed[1].flights[0].position).toBeDefined();
  expect(observed[2].flights[0].position).toBeDefined();

  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [towerKey]: 1 } };
  const config = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  const squad = (id: number, typeKey: string, fleetId: number) => buildSquad(config, { id, fleetId, ownerId: fleetId, typeKey, count: 1 })!;
  const fort = squad(1, 'jianbi', 1);
  fort.position = sub(nativeFort.pos, battleOrigin);
  const placement = buildEmplacement(fort, fort.tactics!.deployments[0], 0, 1, 0);
  placement.position = v3();
  placement.ships[0].position = v3();
  fort.emplacements = [placement];
  const carriers = [near, damaged, distant].map((parent, i) => {
    const q = squad(i + 2, 'na_03', 2);
    q.position = sub(parent.pos, battleOrigin);
    q.ships[0].aircraft = structuredClone(observed[i]);
    return q;
  });
  const cold = squad(5, 'na_03', 2);
  cold.position = carriers[0].position;
  const coldFlight = structuredClone(observed[0].flights[0]);
  delete coldFlight.position;
  cold.ships[0].aircraft = { reserve: { na_u1: 0 }, flights: [coldFlight] };
  const unknown = squad(6, 'na_03', 2);
  unknown.position = carriers[0].position;
  const unknownFlight = structuredClone(observed[0].flights[0]);
  delete unknownFlight.pointDefenseSignature;
  unknown.ships[0].aircraft = { reserve: { na_u1: 0 }, flights: [unknownFlight] };
  const force = (id: number): BForce => ({ fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0,
    retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
  const state: BState = {
    round: 0, sides: [
      { label: '', forces: [force(1)], squads: [fort], waves: [] },
      { label: '', forces: [force(2)], squads: [...carriers, cold, unknown], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const unit = (q: BSquad, side: 0 | 1, parent?: BSquad): NumericCombatant =>
    ({ squad: q, parent, side, force: state.sides[side].forces[0], count: 1, crew: 1, elite: 0 });
  const groups: [NumericCombatant[], NumericCombatant[]] = [
    [unit(fort, 0), unit(placement, 0, fort)], state.sides[1].squads.map((q) => unit(q, 1)),
  ];
  advanceEngagement(state, groups, armedAt, () => 0.5, () => {}, false);
  sys.step(1);
  const after = [near, damaged, distant].map(snapshot);
  expect(after[0].flights[0].hp.shield).toBe(observed[0].flights[0].hp.shield - 54);
  expect(after[0].flights[1].hp).toEqual(observed[0].flights[1].hp);
  expect(after[1].flights).toEqual([]);
  expect(after[2].flights[0].hp).toEqual(observed[2].flights[0].hp);
  for (const [i, q] of carriers.entries()) {
    const saved = q.ships[0].aircraft!;
    expect(saved.flights.map(({ hp }) => hp)).toEqual(after[i].flights.map(({ hp }) => hp));
    expect(saved.reserve).toEqual(after[i].reserve);
  }
  expect(coldFlight.hp).toEqual(observed[0].flights[0].hp);
  expect(unknownFlight.hp).toEqual(observed[0].flights[0].hp);
  const restored = carrier(9_000, -500);
  restoreBattleAircraft(sys, restored, carriers[1].ships[0].aircraft!, battleOrigin);
  expect(liveBattleCraft(sys, [restored.id])).toEqual([]);
  expect(snapshot(restored).reserve.na_u1).toBe(0);
});
