import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { configureNpcCraft, directNpcCraft } from '../src/space/craft';
import { liveModuleRange } from '../src/space/modules';
import { routeEnergyCost } from '../src/space/routeMechanics';
import { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, origin, pack, seededRng } from './helpers';

it('fires at a subcraft in range and spends the pulse laser cycle cost', () => {
  const fitting = { ...pack.fittings.fit_zhaobi_std, modules: ['pulse_laser_m'] };
  const sys = new StarSystem(makeSystem().layout, { ...pack, fittings: { ...pack.fittings, [fitting.key]: fitting } }, seededRng());
  const squad = sys.ai.createSquadron(sys, { name: '照壁', owner: 1, side: 'player', fitting: fitting.key, count: 1, pos: origin() });
  const defender = sys.ship(squad.shipIds[0])!;
  const carrier = sys.spawnShip({ fitting: 'fit_qianliya_std', owner: 2, side: 'rival', isPlayerShip: false, pos: offset(30_000) });
  const laser = defender.modules[0];
  const range = liveModuleRange(sys, defender, laser.type);
  expect(sys.setSpeed(defender.id, 0)).toBeNull();

  for (let i = 0; i < 20; i++) {
    expect(sys.step(1).combat.some((event) => event.kind === 'fire' && event.src === defender.id)).toBe(false);
  }
  expect(defender.activeTarget).toBe(carrier.id);
  expect(dist(defender.pos, carrier.pos)).toBeGreaterThan(range);
  expect(laser.active).toBe(false);
  expect(defender.energy).toBe(defender.fitted.attrs.energyMax);

  configureNpcCraft(sys.pack, carrier, undefined);
  let fired = false;
  for (let i = 0; i < 120 && !fired; i++) {
    directNpcCraft(sys, carrier, defender);
    const { energyMax, energyRegen } = defender.fitted.attrs;
    const available = Math.min(energyMax, defender.energy + energyRegen);
    const shot = sys.step(1).combat.find((event) => event.kind === 'fire' && event.src === defender.id);
    if (shot?.kind !== 'fire') continue;
    const child = sys.ship(shot.dst);
    expect(shot.weapon).toBe(laser.type.key);
    expect(child?.typeKey).toBe('subcraft');
    expect(dist(defender.pos, child!.pos)).toBeLessThanOrEqual(range);
    expect(dist(defender.pos, carrier.pos)).toBeGreaterThan(range);
    expect(defender.energy).toBeCloseTo(available - routeEnergyCost(defender, laser.type));
    fired = true;
  }
  expect(fired).toBe(true);
});
