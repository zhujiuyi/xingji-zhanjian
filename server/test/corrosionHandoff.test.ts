import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { destroyShip } from '../src/space/combat';
import {
  phaseBlink,
  restoreCorrosion,
  restoreCorrosionEtch,
  snapshotCorrosion,
  snapshotCorrosionEtch,
} from '../src/space/routeMechanics';
import { makeSystem, offset, origin, run } from './helpers';

it('restores live corrosion pulses and armor etch at a different clock after the firing ship is destroyed', () => {
  const before = makeSystem(() => 0.5);
  const source = before.spawnShip({ shipType: 'daiweina', modules: ['spore_sprayer_m', 'spore_sprayer_m'],
    owner: 7, side: 'player', isPlayerShip: false, pos: origin() });
  const target = before.spawnShip({ fitting: 'fit_chengxin_std', owner: 8, side: 'rival', isPlayerShip: false, pos: offset(1_000) });
  expect(before.lock(source.id, target.id)).toBeNull();
  run(before, 10);
  target.hp.shield = 0;
  for (const weapon of source.modules) expect(before.activateModule(source.id, weapon.slot, target.id, true)).toBeNull();
  run(before, 1);
  destroyShip(before, source, null);
  run(before, 3);

  const effects = snapshotCorrosion(before);
  const etch = snapshotCorrosionEtch(target, before.time);
  expect(effects).toHaveLength(2);
  for (const effect of effects) expect(effect).toMatchObject({ sourceId: source.id, sourceOwnerId: 7, targetId: target.id, remaining: 5, nextInS: 1 });
  expect(etch).toEqual({ stacks: 1, remainingS: 12 });
  before.removeEntity(target.id);
  expect(snapshotCorrosion(before)).toEqual([]);

  const after = makeSystem(() => 0.5);
  run(after, 31);
  const restored = after.spawnShip({ fitting: 'fit_chengxin_std', owner: 8, side: 'rival', isPlayerShip: false,
    pos: offset(1_000), hp: target.hp });
  restored.battleTotals = { dealt: 0, taken: 0, repaired: 0 };
  restoreCorrosion(after, effects.map((effect) => ({ ...effect, sourceId: -1, targetId: restored.id })));
  restoreCorrosionEtch(restored, after.time, etch);
  expect(snapshotCorrosionEtch(restored, after.time)).toEqual(etch);

  const blink = restored.modules.find(({ type }) => type.family === 'phaseBlink')!;
  const position = restored.pos;
  expect(phaseBlink(after, restored, blink.type, { x: 1, y: 0, z: 0 }, 5_000, false)).toBeNull();
  run(after, 1);
  expect(dist(position, restored.pos)).toBeCloseTo(5_000);
  expect(snapshotCorrosion(after).map(({ remaining }) => remaining)).toEqual([4, 4]);
  expect(snapshotCorrosionEtch(restored, after.time)).toEqual({ stacks: 1, remainingS: 11 });
  expect(restored.battleTotals.characterDamage?.[7]).toBeGreaterThan(0);
  run(after, 4);
  expect(snapshotCorrosion(after)).toEqual([]);
  run(after, 7);
  expect(snapshotCorrosionEtch(restored, after.time)).toBeUndefined();
});
