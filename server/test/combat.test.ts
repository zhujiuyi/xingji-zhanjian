import { describe, expect, it } from 'vitest';
import { effectiveHp, lockTime } from '@xj/shared/formulas/combat';
import { hullCombatOf } from '@xj/shared/formulas/military';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { panelDps } from '../src/ai/targetScore';
import { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, origin, pack, run, spawnNpc, spawnPlayer } from './helpers';

/** 掷骰永远命中、伤害随机系数取 0.9 的随机数源。 */
const alwaysHit = () => 0;

describe('targeting', () => {
  it('启程出厂装配能在靶场完成数轮开火练习，普通劫掠艇保留原耐久', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys, 'fit_qicheng');
    const target = spawnNpc(sys, 'npc_training_target', offset(5_000));
    const raider = spawnNpc(sys, 'npc_story_training_raider', offset(25_000));
    expect(me.fitted.weaponDamageMult.S).toBeCloseTo(1.2);
    expect(target.hpMax).toEqual({ shield: 76, armor: 76, structure: 68 });
    expect(raider.hpMax).toEqual({ shield: 420, armor: 420, structure: 380 });
    expect(sys.lock(me.id, target.id)).toBeNull();
    run(sys, 5);
    for (const slot of [0, 1]) expect(sys.activateModule(me.id, slot, target.id)).toBeNull();
    let seconds = 0;
    while (sys.ship(target.id) && seconds < 18) {
      sys.step(1);
      seconds++;
    }
    expect(seconds).toBeGreaterThan(3);
    expect(seconds).toBeLessThanOrEqual(13);
  });

  it('lock takes formula time', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(10_000));
    expect(sys.lock(me.id, t.id)).toBeNull();
    const need = lockTime(me.fitted.attrs.lockTimeBase, t.fitted.attrs.signature);
    run(sys, Math.floor(need));
    expect(me.activeTarget).toBeNull();
    run(sys, 1);
    expect(me.activeTarget).toBe(t.id);
  });

  it('lock rejected beyond range', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(80_000));
    const err = sys.lock(me.id, t.id);
    expect(err?.code).toBe('OUT_OF_RANGE');
    expect(err?.params?.required).toBe(me.fitted.attrs.lockRange);
  });
});

describe('modules and damage', () => {
  it('processes both lethal shots when weapon cycles arrive in the same simulation step', () => {
    const sys = makeSystem(alwaysHit);
    const attacker = sys.spawnShip({ shipType: 'shuttle_spear', modules: ['rapid_gun_s'], pos: origin(), side: 'player', owner: null, isPlayerShip: false });
    const defender = sys.spawnShip({ shipType: 'shuttle_spear', modules: ['rapid_gun_s'], pos: offset(1_000), side: 'rival', owner: null, isPlayerShip: false });
    expect(sys.lock(attacker.id, defender.id)).toBeNull();
    expect(sys.lock(defender.id, attacker.id)).toBeNull();
    run(sys, 5);
    attacker.hp = { shield: 0, armor: 0, structure: 1 };
    defender.hp = { ...attacker.hp };
    expect(sys.activateModule(attacker.id, attacker.modules[0].slot, defender.id)).toBeNull();
    expect(sys.activateModule(defender.id, defender.modules[0].slot, attacker.id)).toBeNull();
    expect(sys.step(1).kills.map((kill) => kill.shipId).sort()).toEqual([attacker.id, defender.id].sort());
  });
  it('fires within the extra range granted by a fitted range rig', () => {
    const sys = makeSystem(alwaysHit);
    const me = sys.spawnShip({
      shipType: 'qicheng',
      modules: ['rapid_gun_s', 'rig_weapon_range_extension_s'],
      side: 'player',
      owner: 1,
      isPlayerShip: true,
      pos: origin(),
    });
    const target = spawnNpc(sys, 'npc_raider', offset(14_200));
    expect(sys.lock(me.id, target.id)).toBeNull();
    run(sys, 5);
    expect(sys.activateModule(me.id, 0)).toBeNull();
    expect(sys.step(1).combat).toContainEqual(expect.objectContaining({ kind: 'fire', src: me.id, dst: target.id, hit: true }));
  });

  it('uses the same fitted damage and passive resistance for combat stats and realtime shots', () => {
    const baseFit = pack.fittings.fit_spear_std;
    const testFit = { ...baseFit, modules: ['rapid_gun_s', 'kinetic_loader', 'resist_coating_kin'] };
    const config = { ...pack, fittings: { ...pack.fittings, [baseFit.key]: testFit } };
    const sys = new StarSystem(lifengLayout(), config, alwaysHit);
    const me = spawnPlayer(sys);
    const t = sys.spawnShip({ fitting: baseFit.key, side: 'unflagged', owner: null, isPlayerShip: false, pos: offset(1_000) });
    expect(hullCombatOf(config, baseFit.shipType)?.dps).toBeCloseTo(panelDps(me));
    expect(hullCombatOf(config, baseFit.shipType)?.ehp).toBeCloseTo(effectiveHp(t.hp, t.fitted.resists));

    sys.lock(me.id, t.id);
    run(sys, 5);
    expect(sys.activateModule(me.id, 0)).toBeNull();
    const shield = t.hp.shield;
    const weapon = config.modules.rapid_gun_s;
    sys.step(1);
    const expectedKin = weapon.damage!.kin * 1.1 * me.fitted.weaponDamageMult.S * 0.9 * (1 - 0.325);
    const expectedExp = weapon.damage!.exp * me.fitted.weaponDamageMult.S * 0.9 * (1 - 0.3);
    expect(shield - t.hp.shield).toBeCloseTo(expectedKin + expectedExp);
  });

  it('turret cycle consumes ammo cycle and deals damage', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(1_000));
    sys.lock(me.id, t.id);
    run(sys, 3);
    expect(sys.activateModule(me.id, 0)).toBeNull();
    const shieldBefore = t.hp.shield;
    const r = sys.step(1);
    const fire = r.combat.find((e) => e.kind === 'fire');
    expect(fire).toMatchObject({ kind: 'fire', src: me.id, dst: t.id, hit: true });
    expect(t.hp.shield).toBeLessThan(shieldBefore);
    // 周期 3 s：下一步不再开火
    expect(sys.step(1).combat.some((e) => e.kind === 'fire' && e.src === me.id)).toBe(false);
  });

  it('afterburner raises max speed while active and costs energy', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const base = me.fitted.attrs.maxSpeed;
    const abSlot = me.modules.find((m) => m.type.family === 'afterburner')!.slot;
    sys.activateModule(me.id, abSlot);
    const e0 = me.energy;
    run(sys, 1);
    expect(me.fitted.attrs.maxSpeed).toBeCloseTo(base * 2.2, 3);
    expect(me.energy).toBeLessThan(e0);
    sys.deactivateModule(me.id, abSlot);
    run(sys, 12);
    expect(me.fitted.attrs.maxSpeed).toBeCloseTo(base, 3);
  });

  it('missile volley lands after flight time', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys, 'fit_longji_std');
    const t = spawnNpc(sys, 'npc_raider', offset(20_000));
    sys.lock(me.id, t.id);
    run(sys, 6);
    const slot = me.modules.find((m) => m.type.family === 'missile')!.slot;
    expect(sys.activateModule(me.id, slot)).toBeNull();
    const r = sys.step(1);
    const volley = r.combat.find((e) => e.kind === 'missileVolley');
    expect(volley).toBeDefined();
    const arriveAt = (volley as { arriveAt: number }).arriveAt;
    expect(arriveAt - sys.time).toBe(Math.ceil(20_000 / 3_500));
    let hitAt = -1;
    for (let i = 0; i < 10 && hitAt < 0; i++) {
      const s = sys.step(1);
      if (s.combat.some((e) => e.kind === 'missileHit')) hitAt = sys.time;
    }
    expect(hitAt).toBe(arriveAt);
  });

  it('drops lock and stops modules when target destroyed', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(1_000));
    sys.lock(me.id, t.id);
    run(sys, 3);
    t.hp = { shield: 0, armor: 0, structure: 1 };
    sys.activateModule(me.id, 0);
    const r = sys.step(1);
    expect(r.combat.some((e) => e.kind === 'explode' && e.id === t.id)).toBe(true);
    expect(r.despawned).toContain(t.id);
    expect(me.locks).toHaveLength(0);
    expect(me.activeTarget).toBeNull();
    run(sys, 4);
    expect(me.modules[0].active).toBe(false);
  });

  it('bounty credited to killer', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    const t = spawnNpc(sys, 'npc_raider', offset(1_000));
    sys.lock(me.id, t.id);
    run(sys, 3);
    t.hp = { shield: 0, armor: 0, structure: 1 };
    sys.activateModule(me.id, 0);
    const r = sys.step(1);
    expect(r.combat).toContainEqual({ kind: 'bounty', shipId: me.id, amount: 600 });
    expect(sys.wallets.get(1)).toBe(600);
  });

  it('cannot activate weapon without lock', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    spawnNpc(sys, 'npc_raider', offset(1_000));
    expect(sys.activateModule(me.id, 0)?.code).toBe('ILLEGAL_TARGET');
  });
});
