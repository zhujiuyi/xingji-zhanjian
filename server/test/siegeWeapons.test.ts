import { expect, it } from 'vitest';
import { movementMaxSpeed } from '../src/space/movement';
import { setSiegeStance, siegeDeployed } from '../src/space/siegeWeapons';
import { makeSystem, offset, origin, run } from './helpers';

it('deploys and retracts a dreadnought siege stance and fires its fitted siege artillery', () => {
  const sys = makeSystem(() => 0);
  const gunner = sys.spawnShip({ shipType: 'pili', modules: ['siege_cannon'], side: 'player', owner: null, isPlayerShip: true, pos: origin() });
  const target = sys.spawnShip({ shipType: 'pili', modules: [], side: 'rival', owner: null, isPlayerShip: false, pos: offset(10_000) });
  expect(sys.lock(gunner.id, target.id)).toBeNull();
  expect(setSiegeStance(sys, gunner, true)).toBeNull();
  run(sys, 29);
  expect(siegeDeployed(gunner, sys.time)).toBe(false);
  expect(movementMaxSpeed(gunner, sys.time)).toBe(0);
  run(sys, 1);
  expect(siegeDeployed(gunner, sys.time)).toBe(true);
  expect(sys.activateModule(gunner.id, gunner.modules[0].slot, target.id)).toBeNull();
  const fired = sys.step(1).combat.find((event) => event.kind === 'fire' && event.src === gunner.id);
  expect(fired).toMatchObject({ kind: 'fire', weapon: 'siege_cannon', hit: true });
  expect(target.hp.shield).toBeLessThan(target.hpMax.shield);
  expect(setSiegeStance(sys, gunner, false)).toBeNull();
  run(sys, 30);
  expect(movementMaxSpeed(gunner, sys.time)).toBeGreaterThan(0);
});

it('charges a titan superweapon for thirty seconds, discharges, and begins its cooldown', () => {
  const sys = makeSystem(() => 0);
  sys.layout.band = 'low';
  const gunner = sys.spawnShip({ shipType: 'kaitian', modules: ['superweapon'], side: 'player', owner: null, isPlayerShip: true, pos: origin() });
  const target = sys.spawnShip({ shipType: 'pili', modules: [], side: 'rival', owner: null, isPlayerShip: false, pos: offset(10_000) });
  expect(sys.lock(gunner.id, target.id)).toBeNull();
  run(sys, 30);
  expect(sys.activateModule(gunner.id, gunner.modules[0].slot, target.id)).toBeNull();
  expect(movementMaxSpeed(gunner, sys.time)).toBe(0);
  run(sys, 29);
  expect(target.hp.shield).toBe(target.hpMax.shield);
  const fired = sys.step(1).combat.find((event) => event.kind === 'fire' && event.src === gunner.id);
  expect(fired).toMatchObject({ kind: 'fire', weapon: 'superweapon', hit: true });
  expect(target.hp.shield).toBeLessThan(target.hpMax.shield);
  expect(gunner.modules[0].superReadyAt).toBe(sys.time + 900);
  expect(movementMaxSpeed(gunner, sys.time)).toBeGreaterThan(0);
});

it('keeps an NPC siege posture during the next gun target lock', () => {
  const sys = makeSystem(() => 0);
  const squadron = sys.ai.createSquadron(sys, { name: 'Siege', fitting: 'fit_suoermo_std', side: 'player', owner: 1, count: 1, pos: origin() });
  const dreadnought = sys.ship(squadron.shipIds[0])!;
  const first = sys.spawnShip({ shipType: 'zhenyue', modules: [], side: 'rival', owner: null, isPlayerShip: false, pos: offset(26_000) });
  for (let i = 0; i < 100 && sys.ship(first.id); i++) sys.step(1);
  expect(sys.ship(first.id)).toBeUndefined();
  expect(siegeDeployed(dreadnought, sys.time)).toBe(true);
  const next = sys.spawnShip({ shipType: 'zhenyue', modules: [], side: 'rival', owner: null, isPlayerShip: false, pos: offset(41_000) });

  const nextLock = () => dreadnought.locks.find((lock) => lock.targetId === next.id);
  for (let i = 0; i < 20 && !nextLock(); i++) sys.step(1);
  const completesAt = nextLock()?.doneAt;
  expect(completesAt).toBeGreaterThan(sys.time);
  expect(siegeDeployed(dreadnought, sys.time)).toBe(true);

  let resumedAt: number | undefined;
  for (let i = 0; i < 40 && resumedAt == null; i++) {
    const step = sys.step(1);
    if (step.combat.some((event) => event.kind === 'fire' && event.src === dreadnought.id && event.dst === next.id)) resumedAt = sys.time;
  }
  expect(resumedAt).toBeGreaterThanOrEqual(completesAt!);
  expect(siegeDeployed(dreadnought, sys.time)).toBe(true);
});
