import { buildSquad, type BForce, type BState, type BSquad } from '@xj/shared/formulas/battle';
import { advanceEngagement, type NumericCombatant } from '@xj/shared/formulas/numericEngagement';
import { dist, v3 } from '@xj/shared/math/vec3';
import { intrusionDuration } from '@xj/shared/formulas/tacticalSystems';
import { expect, it } from 'vitest';
import { activate } from '../src/space/modules';
import { craftLinkBroken } from '../src/space/routeMechanics';
import { makeSystem, offset, origin, pack, run } from './helpers';

const force = (fleetId: number): BForce => ({
  fleetId, ownerId: fleetId, commanderId: null, damageK: 1, hpK: 1, resist: 0, retreatAt: 1,
  priority: 'large', startPower: 1, withdrawing: null, gone: false,
});
const unit = (squad: BSquad, side: 0 | 1): NumericCombatant => ({
  squad, side, force: force(squad.fleetId!), count: 1, crew: 1, elite: 0,
});
const target = (source: NumericCombatant, destination: NumericCombatant) => {
  source.aim = destination;
  source.assignments = [{ target: destination, ship: destination.squad.ships[0], launchers: source.squad.ships }];
  source.squad.engagement = { energy: source.squad.tactics!.attrs.energyMax, due: [], activeUntil: [], target: destination.squad.id, lockedAt: 0 };
};

function numericDuel(distance: number, sourceVelocity: number, targetVelocity: number, withEscort = false) {
  const hull = (id: number, typeKey: string, x: number, speed: number) => {
    const q = buildSquad(pack, { id, fleetId: id, ownerId: id, typeKey, count: 1 })!;
    q.position = q.ships[0].position = v3(x);
    q.velocity = q.ships[0].velocity = v3(speed);
    return q;
  };
  const ns = unit(hull(1, 'ns_03', 0, sourceVelocity), 0);
  const carrier = unit(hull(2, 'qianliya', distance, targetVelocity), 1);
  const escort = withEscort ? unit(hull(3, 'ns_03', distance + 2_000, 0), 1) : undefined;
  target(ns, carrier);
  target(carrier, ns);
  if (escort) target(escort, ns);
  const opponents = escort ? [carrier, escort] : [carrier];
  const state: BState = {
    round: 0, sides: [
      { label: '', forces: [ns.force], squads: [ns.squad], waves: [] },
      { label: '', forces: opponents.map(u => u.force), squads: opponents.map(u => u.squad), waves: [] },
    ], events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
  };
  const tick = (t: number) => advanceEngagement(state, [[ns], opponents], t, () => 0, () => {}, false);
  return { ns, carrier, escort, state, tick };
}

it('cancels a real-time intrusion when a fired-on carrier moves out of range and back', () => {
  const sys = makeSystem(() => 0);
  const source = sys.spawnShip({ fitting: 'fit_ns_03_std', side: 'player', owner: 1, isPlayerShip: false, pos: origin() });
  const carrier = sys.spawnShip({ fitting: 'fit_qianliya_std', side: 'rival', owner: 2, isPlayerShip: false, pos: offset(24_200) });
  const link = source.modules.find(m => m.type.family === 'intrusionLink')!;
  const launcher = source.modules.find(m => m.type.family === 'missile')!;
  expect(sys.lock(source.id, carrier.id)).toBeNull();
  run(sys, 6);
  expect(sys.activateModule(source.id, launcher.slot, carrier.id)).toBeNull();
  expect(activate(sys, source.id, link.slot, carrier.id, false, { intrusionEffect: 'breakLink' })).toBeNull();
  const originalDue = sys.time + intrusionDuration(carrier.shipType, carrier.fitted.attrs.scanStrength!, source.fitted.attrs.intrusionStrength!);
  expect(sys.issueMove(carrier.id, { kind: 'direction', dir: v3(1) })).toBeNull();

  let volley = false;
  for (let i = 0; i < 18 && dist(source.pos, carrier.pos) <= 25_000; i++) {
    const frame = sys.step(1);
    volley ||= frame.combat.some(e => e.kind === 'missileVolley' && e.src === source.id);
  }
  expect(volley).toBe(true);
  expect(dist(source.pos, carrier.pos)).toBeGreaterThan(25_000);
  expect(link.active).toBe(true);
  sys.step(1);
  expect(link.active).toBe(false);

  expect(sys.issueMove(carrier.id, { kind: 'direction', dir: v3(-1) })).toBeNull();
  for (let i = 0; i < 20 && dist(source.pos, carrier.pos) > 25_000; i++) sys.step(1);
  expect(dist(source.pos, carrier.pos)).toBeLessThanOrEqual(25_000);
  while (sys.time <= originalDue) sys.step(1);
  expect(craftLinkBroken(carrier, sys.time)).toBe(false);
  expect(activate(sys, source.id, link.slot, carrier.id, false, { intrusionEffect: 'breakLink' })?.code).toBe('ON_COOLDOWN');
});

it('cancels a numeric intrusion on the first out-of-range step and cannot complete it after re-entry', () => {
  const { ns, carrier, state, tick } = numericDuel(24_200, -195, 150);
  const hacking = ns.squad.engagement!;
  const victim = carrier.squad.engagement!;
  const slot = ns.squad.tactics!.modules.findIndex(m => m.family === 'intrusionLink');

  tick(1);
  const originalDue = hacking.intrusionReady!;
  expect(originalDue).toBeGreaterThan(1);
  expect(state.missiles?.some(m => m.from === ns.squad.id)).toBe(true);
  carrier.force.withdrawing = 5;

  let exit = 1;
  for (let i = 2; i <= 20; i++) {
    tick(i);
    exit = i;
    if (dist(ns.squad.position!, carrier.squad.position!) > 25_000) break;
  }
  expect(exit).toBeLessThan(originalDue);
  expect(dist(ns.squad.position!, carrier.squad.position!)).toBeGreaterThan(25_000);
  expect.soft(hacking.intrusionReady).toBeUndefined();
  expect.soft(hacking.due[slot]).toBe(exit + 30);
  for (let i = exit + 1; i <= exit + 8; i++) tick(i);
  carrier.force.withdrawing = null;
  let reentry = exit + 8;
  for (let i = reentry + 1; i < exit + 30; i++) {
    tick(i);
    reentry = i;
    if (dist(ns.squad.position!, carrier.squad.position!) <= 25_000) break;
  }
  expect(reentry).toBeGreaterThan(originalDue);
  expect(dist(ns.squad.position!, carrier.squad.position!)).toBeLessThanOrEqual(25_000);
  expect(victim.linkUntil).toBeUndefined();

  const nextStart = exit + 30;
  for (let t = reentry + 1; t <= nextStart; t++) tick(t);
  expect(hacking.intrusionReady).toBeGreaterThan(nextStart);
  const completed = Math.ceil(hacking.intrusionReady!);
  for (let t = nextStart + 1; t <= completed; t++) tick(t);
  expect(victim.linkUntil).toBe(completed + 20);
});

it('discards a numeric channel when an escort ECM breaks the acquired carrier lock', () => {
  const { ns, carrier, escort, tick } = numericDuel(10_000, 0, 0, true);
  const hacking = ns.squad.engagement!;
  const victim = carrier.squad.engagement!;
  const slot = ns.squad.tactics!.modules.findIndex(m => m.family === 'intrusionLink');

  tick(1);
  const originalDue = hacking.intrusionReady!;
  const jamUntil = hacking.jamUntil!;
  expect(originalDue).toBeGreaterThan(1);
  expect(jamUntil).toBeGreaterThan(1);
  expect(hacking.jamSourceId).toBe(escort!.squad.id);
  escort!.force.withdrawing = 5;
  tick(2);
  expect.soft(hacking.intrusionReady).toBeUndefined();
  expect.soft(hacking.due[slot]).toBe(32);
  for (let t = 3; t < 32; t++) tick(t);
  expect(hacking.lockedAt).toBeLessThanOrEqual(31);
  expect(victim.linkUntil).toBeUndefined();
});
