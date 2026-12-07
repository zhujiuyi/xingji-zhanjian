import { describe, expect, it } from 'vitest';
import { lockTime } from '@xj/shared/formulas/combat';
import { makeSystem, offset, run, spawnNpc, spawnPlayer } from './helpers';

/** 掷骰永远命中、伤害随机系数取 0.9 的随机数源。 */
const alwaysHit = () => 0;

describe('targeting', () => {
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
    expect(sys.wallets.get('p1')).toBe(600);
  });

  it('cannot activate weapon without lock', () => {
    const sys = makeSystem(alwaysHit);
    const me = spawnPlayer(sys);
    spawnNpc(sys, 'npc_raider', offset(1_000));
    expect(sys.activateModule(me.id, 0)?.code).toBe('ILLEGAL_TARGET');
  });
});
