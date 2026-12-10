import { describe, expect, it } from 'vitest';
import { lock } from '../src/space/targeting';
import type { StructureEntity } from '../src/space/entity';
import { defaultSettings } from '../src/structure/structureService';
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

  it('applies remote armor repairs at cycle completion within the target layer budget', () => {
    const sys = makeSystem();
    const module = modOf('remoteArmor');
    const target = sys.spawnShip({ shipType: 'shuttle_spear', modules: [], side: 'player', owner: null, isPlayerShip: false, pos: origin() });
    const support = [-1_000, 1_000].map((x) => sys.spawnShip({
      shipType: 'shuttle_spear', modules: [module], side: 'player', owner: null, isPlayerShip: false, pos: { ...origin(), x: origin().x + x },
    }));
    for (const ship of support) expect(lock(sys, ship.id, target.id)).toBeNull();
    run(sys, 5);
    const before = target.hp.armor = target.hpMax.armor / 2;
    for (const ship of support) expect(sys.activateModule(ship.id, ship.modules[0].slot, target.id)).toBeNull();
    run(sys, 1);
    expect(target.hp.armor).toBe(before);
    run(sys, pack.modules[module].cycleTime!);
    expect(target.hp.armor - before).toBeCloseTo(target.hpMax.armor * 0.04);
  });

  it('transfers shields to a friendly occupation device and notifies its state owner', () => {
    const sys = makeSystem();
    const ship = sys.spawnShip({ shipType: 'shuttle_spear', modules: [modOf('remoteShield')], side: 'player', owner: 1, isPlayerShip: false, pos: origin() });
    let persistedHp = 0;
    sys.siege.host = {
      populate() {}, onDestroyed() {}, hostile: () => false, shieldUp: () => false,
      canRepairDevice: (target, pilot) => target.siege?.role === 'device' && pilot.owner === 1,
      onDamaged: (_sys, entity) => { persistedHp = entity.hp.shield; },
    };
    const target: StructureEntity = {
      id: sys.allocId(), structureId: 1, kind: 'structure', name: '占领装置', typeKey: 'capture_device', radius: 100, visual: '',
      pos: { ...origin(), x: origin().x + 1_000 }, vel: { x: 0, y: 0, z: 0 }, state: 'online', timerEndsAt: null,
      hp: { shield: 500, armor: 1_000, structure: 1_000 }, hpMax: { shield: 1_000, armor: 1_000, structure: 1_000 },
      ownerCorpId: 0, ownerTicker: '', resist: 0.2, signature: 200, turrets: [], rules: defaultSettings('占领装置').turretRules,
      aggressors: new Map(), lastDamagedAt: 0, dirty: false, destroyed: false,
      siege: { role: 'device', planetId: 1, polity: 'xuanqiong' },
    };
    sys.siege.add(sys, target);
    expect(sys.lock(ship.id, target.id)).toBeNull();
    run(sys, 5);
    expect(sys.activateModule(ship.id, ship.modules[0].slot, target.id)).toBeNull();
    run(sys, 1);
    expect(target.hp.shield).toBe(540);
    expect(persistedHp).toBe(540);
  });
});
