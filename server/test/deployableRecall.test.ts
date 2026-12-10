import { expect, it } from 'vitest';
import { craftView, launchCraft, orderCraft } from '../src/space/craft';
import { makeSystem, offset, origin, pack, run } from './helpers';

it('recovers a deployed platform after twenty seconds within recall range', () => {
  const sys = makeSystem();
  const parent = sys.spawnShip({ shipType: 'pili', modules: [], side: 'player', owner: null, isPlayerShip: true, pos: offset(9_000) });
  const type = Object.values(pack.modules).find((module) => module.family === 'deployable')!;
  launchCraft(sys, parent, type.key, 1, origin());
  run(sys, 120);
  const [unit] = craftView(sys, parent, [], 0).active;
  expect(orderCraft(sys, parent, { kind: 'recall', ids: [unit.id] })).toBeNull();
  run(sys, 20);
  parent.pos = origin();
  run(sys, 1);
  expect(craftView(sys, parent, [], 0).active[0].mode).toBe('returning');
  run(sys, 19);
  expect(sys.ship(unit.id)).toBeTruthy();
  run(sys, 1);
  expect(sys.ship(unit.id)).toBeUndefined();
});
