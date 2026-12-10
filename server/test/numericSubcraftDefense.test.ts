import { buildSquad, resolveRound, ROUND_S, type BForce, type BState } from '@xj/shared/formulas/battle';
import { SUBCRAFT_GROUP_SIZE, SUBCRAFT_MOTION, SUBCRAFT_UNIT_HP } from '@xj/shared/formulas/aircraft';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { integrate } from '@xj/shared/sim/steering';
import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { pack } from './helpers';

const force = (fleetId: number): BForce => ({
  fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0,
  retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false,
});

it('fires real turret cycles at in-range subcraft while the carrier remains beyond weapon range', () => {
  const defender = buildSquad(pack, { id: 1, fleetId: 1, ownerId: 1, count: 1, typeKey: 'zhaobi' })!;
  const carrier = buildSquad(pack, { id: 2, fleetId: 2, ownerId: 2, count: 1, typeKey: 'qianliya' })!;
  const st: BState = {
    round: 0, startDistance: 30_000, events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
    sides: [
      { label: '', forces: [force(1)], squads: [defender], waves: [] },
      { label: '', forces: [force(2)], squads: [carrier], waves: [] },
    ],
  };
  const gunSlots = defender.tactics!.modules.flatMap((module, slot) => module.family === 'turret' ? [slot] : []);
  const reach = defender.tactics!.mainWeapon!.range;
  const fired = () => gunSlots.some((slot) => (defender.engagement?.due[slot] ?? 0) > 0);
  resolveRound(st, () => 0);
  expect(fired()).toBe(false);
  for (let i = 0; i < 10 && !fired(); i++) resolveRound(st, () => 0);

  expect(fired()).toBe(true);
  expect(carrier.taken).toBe(0);
  expect(dist(carrier.position!, defender.position!)).toBeGreaterThan(reach);
  const groups = carrier.engagement!.subcraftDuel?.groups ?? [];
  expect(groups.length).toBeGreaterThan(0);
  expect(groups.every((group) => group.quantity <= SUBCRAFT_GROUP_SIZE)).toBe(true);
  expect(defender.dealt).toBeGreaterThan(0);
  expect(groups.some((group) => group.hp.a + group.hp.h < group.quantity * (SUBCRAFT_UNIT_HP.armor + SUBCRAFT_UNIT_HP.structure))
    || carrier.hatched! < carrier.tactics!.hatchLimit).toBe(true);

  const child = groups.find((group) => group.slot === carrier.engagement?.subcraftDuel?.assigned)!;
  const launcher = defender.ships[0];
  const tactics = defender.tactics!;
  const at = st.round * ROUND_S + 1;
  const propulsion = tactics.modules.findIndex((module) => module.family === 'afterburner');
  const boost = (defender.engagement?.activeUntil[propulsion] ?? 0) > at ? tactics.propulsion : undefined;
  const expected = integrate({ pos: launcher.position!, vel: launcher.velocity!, radius: tactics.radius,
    maxSpeed: boost?.speed ?? tactics.attrs.maxSpeed, speedFrac: 1, tau: boost?.tau ?? tactics.tau },
    { kind: 'orbit', target: carrier.id, radius: tactics.mainWeapon!.optimal! * (1 + launcher.rangeError!) },
    { pos: child.position, vel: child.velocity, radius: SUBCRAFT_MOTION.radius }, 1, 1);
  const enemy: NumericCombatant = { squad: carrier, side: 1, force: st.sides[1].forces[0], count: 1, crew: 1, elite: 0 };
  const shooter: NumericCombatant = { squad: defender, side: 0, force: st.sides[0].forces[0], count: 1, crew: 1, elite: 0,
    aim: enemy, assignments: [{ target: enemy, ship: carrier.ships[0], launchers: [launcher] }] };
  enemy.aim = shooter;
  advanceEngagement(st, [[shooter], [enemy]], at, () => 0, () => {}, false);
  expect(dist(launcher.position!, expected.pos)).toBeLessThan(1e-6);
  expect(dist(launcher.velocity!, expected.vel)).toBeLessThan(1e-6);
});
