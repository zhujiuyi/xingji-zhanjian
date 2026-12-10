import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { craftView, launchCraft, restoreHatchedCraft, validateLaunch } from '../src/space/craft';
import type { ShipEntity } from '../src/space/entity';
import { makeSystem, offset, origin, pack } from './helpers';

const hp = (ship: ShipEntity) => ship.hp.shield + ship.hp.armor + ship.hp.structure;

it('damages each surviving subcraft equally in a group or in separate hulls', () => {
  const damageFromOnePulse = (grouped: boolean) => {
    const sys = makeSystem();
    const defender = sys.spawnShip({ fitting: 'fit_jianbi_std', owner: 1, side: 'player', isPlayerShip: false, pos: origin() });
    const mother = sys.spawnShip({ fitting: 'fit_qianliya_std', owner: 2, side: 'rival', isPlayerShip: false, pos: offset(8_000) });
    const distant = sys.spawnShip({ fitting: 'fit_qianliya_std', owner: 2, side: 'rival', isPlayerShip: false, pos: offset(25_000) });
    const type = pack.modules.deploy_point_defense;
    const reach = type.params!.range!;
    expect(validateLaunch(sys, defender, type.key, 1, 3, origin())).toBeNull();
    launchCraft(sys, defender, type.key, 1, origin());
    const tower = sys.ship(craftView(sys, defender, [], 0).active[0].id)!;

    if (grouped) {
      restoreHatchedCraft(sys, mother, 4);
      // 保存时这组有一架损失，其余三架的总装甲和结构仍是满值。
      const batch = sys.ship(craftView(sys, mother, [], 0).active[0].id)!;
      batch.hp.armor = batch.hpMax.armor * 0.75;
      batch.hp.structure = batch.hpMax.structure * 0.75;
    } else {
      for (let i = 0; i < 3; i++) restoreHatchedCraft(sys, mother, 1);
    }
    restoreHatchedCraft(sys, distant, 1);
    const nearbyCraft = craftView(sys, mother, [], 0).active;
    const children = nearbyCraft.map(({ id }) => sys.ship(id)!);
    const outside = sys.ship(craftView(sys, distant, [], 0).active[0].id)!;
    const sum = () => children.reduce((total, child) => total + hp(child), 0);
    expect(nearbyCraft.reduce((total, craft) => total + craft.count, 0)).toBe(3);

    const before = sum();
    const motherHp = hp(mother);
    const outsideHp = hp(outside);
    for (let i = 0; i < 50; i++) {
      const hits = sys.step(1).combat.flatMap((event) => event.kind === 'fire' && event.src === tower.id ? [event.dst] : []);
      if (!hits.length) continue;
      expect(hits).toEqual(children.map((child) => child.id));
      expect(children.every((child) => dist(child.pos, tower.pos) <= reach)).toBe(true);
      expect(dist(outside.pos, tower.pos)).toBeGreaterThan(reach);
      expect(hp(mother)).toBe(motherHp);
      expect(hp(outside)).toBe(outsideHp);
      return before - sum();
    }
    throw new Error('point defense did not fire');
  };

  const individualDamage = damageFromOnePulse(false);
  expect(individualDamage).toBeGreaterThan(0);
  expect(damageFromOnePulse(true)).toBeCloseTo(individualDamage);
});
