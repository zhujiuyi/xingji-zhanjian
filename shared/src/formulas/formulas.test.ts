import { describe, expect, it } from 'vitest';
import type { ModuleType, ShipType } from '../config/types';
import { v3 } from '../math/vec3';
import {
  applyDamage,
  BASE_RESISTS,
  lockTime,
  missileDamageFactor,
  turretHitChance,
} from './combat';
import { computeShipAttributes, fittedDamage, stackedMultiplier } from './fitting';
import { alignTimeFromTau, motionTau, stepVelocity } from './motion';

describe('motion', () => {
  it('align time round-trips through tau', () => {
    expect(alignTimeFromTau(motionTau(7, 1, 1))).toBeCloseTo(7, 6);
  });

  it('reaches 75% of target speed after align time', () => {
    const tau = motionTau(4, 1, 1);
    let v = v3();
    const target = v3(100, 0, 0);
    for (let i = 0; i < 400; i++) v = stepVelocity(v, target, 0.01, tau);
    expect(v.x).toBeCloseTo(75, 0);
  });

  it('heavier ship accelerates slower', () => {
    expect(motionTau(4, 1.5, 1)).toBeGreaterThan(motionTau(4, 1, 1));
  });
});

describe('lockTime（2.4 例子）', () => {
  it('frigate locks frigate in about 2 s', () => {
    expect(lockTime(1.3, 40)).toBeCloseTo(2.06, 2);
  });
  it('battleship locks battleship in 3 s and frigate in about 9.5 s', () => {
    expect(lockTime(6, 400)).toBeCloseTo(3, 6);
    expect(lockTime(6, 40)).toBeCloseTo(9.49, 2);
  });
  it('clamps to [1, 60]', () => {
    expect(lockTime(0.1, 5000)).toBe(1);
    expect(lockTime(60, 1)).toBe(60);
  });
});

describe('turretHitChance（5.4）', () => {
  const base = { optimal: 1500, falloff: 6000, tracking: 0.4, weaponSig: 40, targetSig: 40, angularVelocity: 0 };
  it('is 1 inside optimal with no transversal', () => {
    expect(turretHitChance({ ...base, distance: 1000 })).toBe(1);
  });
  it('is 0.5 at optimal + falloff', () => {
    expect(turretHitChance({ ...base, distance: 7500 })).toBeCloseTo(0.5, 6);
  });
  it('is 0 beyond optimal + 2 falloff', () => {
    expect(turretHitChance({ ...base, distance: 13501 })).toBe(0);
  });
  it('tracking halves at angular velocity equal to effective tracking', () => {
    expect(turretHitChance({ ...base, distance: 1000, angularVelocity: 0.4 })).toBeCloseTo(0.5, 6);
  });
  it('big guns miss small fast targets', () => {
    const big = { ...base, tracking: 0.04, weaponSig: 400, targetSig: 40, distance: 1000, angularVelocity: 0.2 };
    expect(turretHitChance(big)).toBeLessThan(0.01);
  });
});

describe('missileDamageFactor（5.5）', () => {
  it('is 1 for big slow target', () => {
    expect(missileDamageFactor(400, 0, 130, 120)).toBe(1);
  });
  it('drops for small fast target', () => {
    expect(missileDamageFactor(40, 480, 130, 120)).toBeCloseTo((40 / 130) * Math.sqrt(120 / 480), 6);
  });
});

describe('applyDamage（5.3）', () => {
  it('damages shield only when shield holds', () => {
    const r = applyDamage({ shield: 500, armor: 500, structure: 500 }, BASE_RESISTS, {
      kin: 100,
      therm: 0,
      exp: 0,
      cor: 0,
    });
    expect(r.hp.shield).toBeCloseTo(410, 6);
    expect(r.hp.armor).toBe(500);
  });

  it('overflows remaining raw damage into armor', () => {
    // 1000 动能打 500 护盾：护盾有效 900，比例 f = 500/900，剩余原始 1000 × 4/9 进入装甲，按装甲抗性 40% 结算
    const r = applyDamage({ shield: 500, armor: 1000, structure: 500 }, BASE_RESISTS, {
      kin: 1000,
      therm: 0,
      exp: 0,
      cor: 0,
    });
    expect(r.hp.shield).toBe(0);
    expect(r.hp.armor).toBeCloseTo(1000 - 1000 * (4 / 9) * 0.6, 6);
    expect(r.destroyed).toBe(false);
  });

  it('destroys when structure reaches 0', () => {
    const r = applyDamage({ shield: 0, armor: 0, structure: 10 }, BASE_RESISTS, { kin: 1000, therm: 0, exp: 0, cor: 0 });
    expect(r.destroyed).toBe(true);
    expect(r.dealt).toBe(10);
  });
});

describe('computeShipAttributes', () => {
  const ship: ShipType = {
    key: 's',
    class: 'frigate',
    slots: { weapon: 3, active: 3, passive: 2, rig: 2 },
    attributes: {
      shieldHp: 500,
      shieldRechargeTime: 300,
      armorHp: 500,
      structureHp: 400,
      energyMax: 300,
      energyRegen: 3,
      maxSpeed: 400,
      mass: 1000,
      agility: 1,
      alignTime: 3,
      warpSpeed: 6,
      lockRange: 40000,
      lockTimeBase: 1.3,
      maxLocks: 4,
      signature: 40,
      cpu: 150,
      power: 55,
      cargo: 200,
    },
    bonuses: [{ attr: 'weaponDamage:S', op: 'pct', value: 5, perLevel: true }],
    model: 'm',
    lengthM: 60,
    basePrice: 30000,
  };
  const ext: ModuleType = {
    key: 'e',
    family: 'shieldExtender',
    size: 'S',
    slotType: 'passive',
    cpu: 1,
    power: 1,
    basePrice: 1,
    modifiers: [{ attr: 'shieldHp', op: 'add', value: 300 }],
  };
  const ab: ModuleType = {
    key: 'a',
    family: 'afterburner',
    size: 'S',
    slotType: 'active',
    cpu: 1,
    power: 1,
    basePrice: 1,
    modifiers: [{ attr: 'maxSpeed', op: 'pct', value: 120 }],
  };

  it('applies hull bonus per skill level and passive modules', () => {
    const f = computeShipAttributes(ship, [ext], 3);
    expect(f.weaponDamageMult.S).toBeCloseTo(1.15, 6);
    expect(f.attrs.shieldHp).toBe(800);
  });

  it('active afterburner only counts when active', () => {
    expect(computeShipAttributes(ship, [ab], 0).attrs.maxSpeed).toBe(400);
    expect(computeShipAttributes(ship, [ab], 0, [ab]).attrs.maxSpeed).toBeCloseTo(880, 6);
  });

  it('module percent bonuses stack with penalty per 5.11', () => {
    // 4 件 +10% 护盾：1.1 × 1.075 × 1.05 × 1.025；第 5 件起不再生效
    const amp: ModuleType = { ...ext, key: 'p', modifiers: [{ attr: 'shieldHp', op: 'pct', value: 10 }] };
    const four = 1.1 * 1.075 * 1.05 * 1.025;
    expect(computeShipAttributes(ship, [amp, amp, amp, amp], 0).attrs.shieldHp).toBeCloseTo(500 * four, 6);
    expect(computeShipAttributes(ship, [amp, amp, amp, amp, amp], 0).attrs.shieldHp).toBeCloseTo(500 * four, 6);
    // 大的排前面；正面、负面各自一组
    expect(stackedMultiplier([5, 20, -10, -4])).toBeCloseTo(1.2 * 1.0375 * 0.9 * 0.97, 9);
    // 舰体加成、技能（无惩罚）逐项相乘，不占叠加名额
    const skill = [{ attr: 'shieldHp', op: 'pct' as const, value: 10 }];
    expect(computeShipAttributes(ship, [amp], 0, [], skill).attrs.shieldHp).toBeCloseTo(500 * 1.1 * 1.1, 6);
    // 加值不受叠加惩罚
    expect(computeShipAttributes(ship, [ext, ext, ext, ext, ext], 0).attrs.shieldHp).toBe(2000);
  });

  it('applies fitted rigs, damage types and resistance stacking', () => {
    const rig: ModuleType = {
      ...ext,
      key: 'rig',
      family: 'rig',
      slotType: 'rig',
      modifiers: [{ attr: 'maxSpeed', op: 'pct', value: -10 }, { attr: 'armorHp', op: 'pct', value: 15 }],
      params: { armorResist_kin: 12 },
    };
    const coater: ModuleType = { ...ext, key: 'coat', family: 'resistCoating', modifiers: [], params: { resist_kin: 25 } };
    const hardener: ModuleType = { ...ab, key: 'hardener', family: 'adaptiveHardener', modifiers: [], params: { resistAll: 15 } };
    const amp: ModuleType = {
      ...ext,
      key: 'amp',
      family: 'damageAmp',
      modifiers: [
        { attr: 'weaponDamageType:kin', op: 'pct', value: 10 },
        { attr: 'missileDamage', op: 'pct', value: 20 },
        { attr: 'droneDamage', op: 'pct', value: 30 },
      ],
    };
    const fit = computeShipAttributes(ship, [rig, coater, hardener, amp], 2, [hardener]);
    expect(fit.attrs.maxSpeed).toBeCloseTo(360);
    expect(fit.attrs.armorHp).toBeCloseTo(575);
    expect(fit.resists.armor.kin).toBeCloseTo(1 - 0.6 * 0.75 * (1 - 0.15 * 0.75) * (1 - 0.12 * 0.5));
    expect(fit.resists.shield.therm).toBeCloseTo(1 - 0.8 * 0.85);

    const damage = { kin: 30, therm: 10, exp: 0, cor: 0 };
    expect(fittedDamage(fit, { family: 'turret', size: 'S' }, damage).kin).toBeCloseTo(30 * 1.1 * 1.1);
    expect(fittedDamage(fit, { family: 'missile', size: 'S' }, damage).therm).toBeCloseTo(10 * 1.1 * 1.2);
    expect(fittedDamage(fit, { family: 'drone', size: 'S' }, damage).therm).toBeCloseTo(10 * 1.3);
  });
});
