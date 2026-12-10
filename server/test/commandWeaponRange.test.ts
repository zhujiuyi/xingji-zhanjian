import { expect, it } from 'vitest';
import { liveModuleRange } from '../src/space/modules';
import { setSiegeStance } from '../src/space/siegeWeapons';
import { makeSystem, offset, origin, run } from './helpers';

it('uses the active offense link when a siege gun starts a normal in-range shot', () => {
  const sys = makeSystem(() => 0);
  const gunner = sys.spawnShip({ shipType: 'tianguang', modules: ['siege_cannon', 'command_link_offense'],
    side: 'player', owner: 1, isPlayerShip: false, pos: origin() });
  const target = sys.spawnShip({ shipType: 'pili', modules: [], side: 'rival', owner: null, isPlayerShip: false, pos: offset(150_000) });
  const [gun, link] = gunner.modules;

  expect(liveModuleRange(sys, gunner, gun.type)).toBe(144_000);
  expect(sys.activateModule(gunner.id, link.slot)).toBeNull();
  expect(sys.lock(gunner.id, target.id)).toBeNull();
  expect(setSiegeStance(sys, gunner, true)).toBeNull();
  run(sys, 30);
  expect(gunner.fitted.weaponRangeMult).toBeCloseTo(1.08);
  expect(liveModuleRange(sys, gunner, gun.type)).toBeCloseTo(155_520);
  expect(sys.activateModule(gunner.id, gun.slot, target.id)).toBeNull();
  const shot = sys.step(1).combat.find((event) => event.kind === 'fire' && event.src === gunner.id);
  expect(shot).toMatchObject({ kind: 'fire', dst: target.id, weapon: 'siege_cannon', hit: true });

  expect(sys.deactivateModule(gunner.id, link.slot)).toBeNull();
  run(sys, 10);
  expect(liveModuleRange(sys, gunner, gun.type)).toBe(144_000);
});
