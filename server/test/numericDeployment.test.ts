import { applyBattleDamage, buildSquad, resolveRound, type BForce, type BState } from '@xj/shared/formulas/battle';
import { validateFitting, slotsFromModules } from '@xj/shared/formulas/fitting';
import { numericPhaseAnchored } from '@xj/shared/formulas/numericEngagement';
import { expect, it } from 'vitest';
import { configureNpcCraft, craftView, directNpcCraft } from '../src/space/craft';
import { makeSystem, offset, origin, pack } from './helpers';

const stocked = { deploy_light_turret: 1, deploy_point_defense: 1, deploy_phase_anchor: 1 };
const DEFAULT = { deploy_light_turret: 1 };
const force = (fleetId: number): BForce => ({
  fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1,
  priority: 'large', startPower: 1, withdrawing: null, gone: false,
});

function numeric(foe: string, bays: Record<string, number> = stocked) {
  const fit = { ...pack.fittings.fit_jianbi_std, bays };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  const fort = buildSquad(fixture, { id: 1, fleetId: 1, ownerId: 1, typeKey: 'jianbi', count: 1 })!;
  const opponent = buildSquad(fixture, { id: 2, fleetId: 2, ownerId: 2, typeKey: foe, count: 1 })!;
  for (const squad of [fort, opponent]) {
    const tactics = squad.tactics!;
    tactics.attrs = { ...tactics.attrs, maxSpeed: 0 };
    tactics.propulsion = undefined;
  }
  const state: BState = {
    round: 0, startDistance: 20_000, sides: [
      { label: '', forces: [force(1)], squads: [fort], waves: [] },
      { label: '', forces: [force(2)], squads: [opponent], waves: [] },
    ],
    events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  return { state, fort, opponent };
}

it.each([
  ['chengxin', 'deploy_phase_anchor'],
  ['qianliya', 'deploy_point_defense'],
  ['zhaobi', 'deploy_light_turret'],
])('chooses the same stocked opening unit against %s in both modes', (foe, expected) => {
  const fit = pack.fittings.fit_jianbi_std;
  const ship = pack.ships.jianbi;
  expect(validateFitting(ship, slotsFromModules(ship, [...fit.modules, ...(fit.rigs ?? [])], pack), pack, { bonusLevel: 3, mods: [] }).ok)
    .toBe(true);
  expect(Object.entries(stocked).reduce((total, [key, count]) => total + (pack.modules[key].volume ?? 0) * count, 0))
    .toBeLessThanOrEqual(ship.attributes.deployBay!);

  const sys = makeSystem();
  const parent = sys.spawnShip({ shipType: 'jianbi', modules: [], side: 'player', owner: 1, pos: origin(), isPlayerShip: false, skillLevel: 3 });
  const target = sys.spawnShip({ shipType: foe, modules: [], side: 'rival', owner: 2, pos: offset(20_000), isPlayerShip: false, skillLevel: 3 });
  configureNpcCraft(pack, parent, stocked);
  directNpcCraft(sys, parent, target);
  expect(craftView(sys, parent, [], 0).active.map(({ typeKey }) => typeKey)).toEqual([expected]);

  const { state, fort } = numeric(foe);
  resolveRound(state, () => 0.5);
  expect(fort.emplacements?.map((squad) => squad.typeKey)).toEqual([expected]);
});

it('only applies the configured phase anchor after arming and inside its radius', () => {
  const { state, fort, opponent } = numeric('chengxin');
  for (let i = 0; i < 4; i++) resolveRound(state, () => 0.5);
  const tower = fort.emplacements![0];
  const armed = tower.deployReadyAt!;
  const radius = pack.modules.deploy_phase_anchor.params!.range;
  const edge = { ...tower.position!, x: tower.position!.x + radius };
  expect(armed).toBeCloseTo(pack.modules.deploy_phase_anchor.params!.deployS * 0.76);
  expect(numericPhaseAnchored(state.sides[0], opponent.position, Math.floor(armed))).toBe(false);
  expect(numericPhaseAnchored(state.sides[0], edge, Math.ceil(armed))).toBe(true);
  expect(numericPhaseAnchored(state.sides[0], { ...edge, x: edge.x + 1 }, Math.ceil(armed))).toBe(false);

  const evasion = opponent.tactics!.modules.find((module) => module.family === 'phaseEvade')!.params!.damageMult;
  const measured = (bays: Record<string, number>) => {
    const fixture = numeric('chengxin', bays);
    for (let i = 0; i < 4; i++) resolveRound(fixture.state, () => 0.5);
    const rt = fixture.opponent.engagement!;
    rt.evadeUntil = 46;
    rt.evadeK = evasion;
    return applyBattleDamage(fixture.state, 0, fixture.fort, fixture.opponent, { kin: 100, therm: 0, exp: 0, cor: 0 }, 40);
  };
  const free = measured(DEFAULT);
  const held = measured(stocked);
  expect(free).toBeGreaterThan(0);
  expect(held / free).toBeCloseTo((1 - (1 - evasion) / 2) / evasion);
});

it.each([true, false])('resolves a nearby incoming salvo with anchor active=%s', (anchor) => {
  const { state, fort, opponent } = numeric('chengxin', anchor ? stocked : DEFAULT);
  for (let i = 0; i < 4; i++) resolveRound(state, () => 0.5);

  const support = buildSquad(pack, { id: 3, fleetId: 1, ownerId: 1, typeKey: 'na_03', count: 1 })!;
  support.position = { ...fort.position! };
  const weapon = support.tactics!.modules.find((module) => module.missile)!;
  fort.tactics!.modules = [];
  for (const deployment of fort.emplacements ?? []) deployment.dps = 0;
  support.tactics!.modules = [];
  support.tactics!.uavDps = 0;
  support.tactics!.aircraft = undefined;
  state.sides[0].squads.push(support);
  state.missiles = [{
    from: support.id, to: opponent.id, side: 0, at: 43, damage: weapon.damage!, ...weapon.missile!, count: 1,
  }];
  const before = opponent.taken;
  resolveRound(state, () => 0.5);
  if (anchor) {
    expect(opponent.engagement!.blinkAt).toBeUndefined();
    expect(opponent.taken).toBeGreaterThan(before);
  } else {
    expect(opponent.engagement!.blinkAt).toBeGreaterThan(40);
    expect(opponent.taken).toBe(before);
  }
});
