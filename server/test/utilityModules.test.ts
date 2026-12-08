import { describe, expect, it } from 'vitest';
import { lock } from '../src/space/targeting';
import { makeSystem, origin, pack, run } from './helpers';

const modOf = (family: string) => {
  const list = Object.values(pack.modules).filter((m) => m.family === family && (m.grade ?? 'std') === 'std' && !m.faction);
  return (list.find((m) => m.size === 'S') ?? list.find((m) => m.size === 'U') ?? list[0]).key;
};

describe('M4 辅助模块（任务 4d）', () => {
  it('repairer neutralizer and scrambler work in realtime', async () => {
    const sys = makeSystem();
    const a = sys.spawnShip({ shipType: 'shuttle_spear', modules: [modOf('armorRepairer'), modOf('energyNeutralizer'), modOf('warpScrambler')], side: 'player', owner: 1, isPlayerShip: false, pos: origin() });
    const b = sys.spawnShip({ shipType: 'shuttle_spear', modules: [], side: 'unflagged', owner: null, isPlayerShip: false, pos: { ...origin(), x: origin().x + 1_500 } });
    expect(lock(sys, a.id, b.id)).toBeNull();
    run(sys, 5);
    // 装甲维修：自己修自己
    a.hp.armor = a.hpMax.armor / 2;
    const slotOf = (family: string) => a.modules.find((m) => m.type.family === family)!.slot;
    expect(sys.activateModule(a.id, slotOf('armorRepairer'), null)).toBeNull();
    // 能量中和、跃迁扰断：对锁定的目标
    expect(sys.activateModule(a.id, slotOf('energyNeutralizer'), b.id)).toBeNull();
    expect(sys.activateModule(a.id, slotOf('warpScrambler'), b.id)).toBeNull();
    const e0 = b.energy;
    run(sys, 3);
    expect(a.hp.armor).toBeGreaterThan(a.hpMax.armor / 2);
    expect(b.energy).toBeLessThan(e0);
    expect(b.scrambled?.points).toBeGreaterThan(0);
    expect(b.scrambled!.until).toBeGreaterThan(sys.time);
  });
});
