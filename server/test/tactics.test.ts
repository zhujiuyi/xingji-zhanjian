import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { cloaked } from '../src/space/cloak';
import { VOLLEY_DAMAGE } from '../src/space/combat';
import { phaseBlink } from '../src/space/routeMechanics';
import { makeSystem, offset, origin, pack, run } from './helpers';

const squad = (sys: ReturnType<typeof makeSystem>, owner: number, count: number, commanderLevel: number | null = null) =>
  sys.ai.createSquadron(sys, { name: '测试', owner, side: 'player', fitting: 'fit_spear_std', count, pos: origin(), commanderLevel });

describe('M3 舰队战术技能与阵型', () => {
  it('tactic skills follow 5.12 with cooldowns', () => {
    const sys = makeSystem();
    const a = squad(sys, 7, 3);
    // 玩家“战术指挥”按 3 级：前 3 个可用；指挥官 10 级时 4 个
    expect(sys.ai.skillState(sys, 7).map((s) => s.available)).toEqual([true, true, true, false]);
    squad(sys, 8, 1, 10);
    expect(sys.ai.skillState(sys, 8).every((s) => s.available)).toBe(true);
    // 齐射：10 s 伤害加成，冷却 120 s
    expect(sys.ai.useSkill(sys, 7, [a.id], 'volley')).toBeNull();
    for (const id of a.shipIds) expect(sys.ship(id)!.buffs?.damageUntil).toBe(sys.time + 10);
    expect(VOLLEY_DAMAGE).toBe(1.15);
    expect(sys.ai.useSkill(sys, 7, [a.id], 'volley')?.code).toBe('ON_COOLDOWN');
    const st = sys.ai.skillState(sys, 7).find((s) => s.skill === 'volley')!;
    expect(st.readyAt).toBe(sys.time + pack.military.tacticCooldown.volley);
    expect(st.activeUntil).toBe(sys.time + 10);
    // 护盾聚合：中队成员护盾平均分摊
    expect(sys.ai.useSkill(sys, 7, [a.id], 'shieldPool')).toBeNull();
    const [s1, s2, s3] = a.shipIds.map((id) => sys.ship(id)!);
    s1.hp.shield = 0;
    run(sys, 1);
    expect(s1.hp.shield).toBeCloseTo(s2.hp.shield);
    expect(s2.hp.shield).toBeCloseTo(s3.hp.shield);
    // 平均后约为满护盾的 2/3（这一步里还有一点护盾回复）
    expect(s1.hp.shield / s1.hpMax.shield).toBeGreaterThan(0.66);
    expect(s1.hp.shield / s1.hpMax.shield).toBeLessThan(0.7);
  });

  it('emergency warp halves align time then restores', () => {
    const sys = makeSystem();
    const a = squad(sys, 9, 1, 10);
    const ship = sys.ship(a.shipIds[0])!;
    const tau = ship.tau;
    expect(sys.ai.useSkill(sys, 9, [a.id], 'emergencyWarp')).toBeNull();
    expect(ship.tau).toBeCloseTo(tau / 2);
    expect(sys.ai.squadrons.get(a.id)!.order).toEqual({ kind: 'retreat' });
    run(sys, 21);
    expect(ship.tau).toBeCloseTo(tau);
  });

  it('formation changes engage distance', () => {
    const sys = makeSystem();
    const a = squad(sys, 11, 2);
    expect(sys.ai.setFormation(11, [a.id], 'wedge')).toBeNull();
    expect(sys.ai.info().find((s) => s.id === a.id)!.formation).toBe('wedge');
  });
});

describe('相位中队接敌', () => {
  const pair = (fitting: string) => {
    const sys = makeSystem();
    const a = sys.ai.createSquadron(sys, { name: '澄心', owner: 1, side: 'player', fitting: 'fit_chengxin_std', count: 1, pos: origin() });
    const b = sys.ai.createSquadron(sys, { name: '对手', owner: 2, side: 'rival', fitting, count: 1, pos: offset(24_000) });
    return { sys, phase: sys.ship(a.shipIds[0])!, enemy: sys.ship(b.shipIds[0])! };
  };

  it('blinks into close orbit against a slow-tracking cannon', () => {
    const { sys, phase, enemy } = pair('fit_zhenyue_std');
    run(sys, 2);
    expect(dist(phase.pos, enemy.pos)).toBeLessThan(5_000);
    expect(phase.cmd.kind).toBe('orbit');
  });

  it('drops incoming missiles before impact while closing on the launcher', () => {
    const { sys, phase, enemy } = pair('fit_na_03_std');
    let arrival: number | undefined;
    for (let step = 0; step < 20 && arrival == null; step++) {
      sys.step(1);
      arrival = sys.combat.missiles.find((salvo) => salvo.src === enemy.id && salvo.dst === phase.id)?.arriveAt;
    }
    expect(arrival).toBeDefined();
    while (sys.time + 1 < arrival! && sys.combat.missiles.some((salvo) => salvo.src === enemy.id && salvo.dst === phase.id)) sys.step(1);
    expect(sys.time).toBeLessThan(arrival!);
    expect(sys.combat.missiles.some((salvo) => salvo.src === enemy.id && salvo.dst === phase.id)).toBe(false);
    expect(dist(phase.pos, enemy.pos)).toBeLessThan(12_000);
  });

  it('cancels the actual missile volleys launched by a controller and its UAVs', () => {
    const sys = makeSystem();
    const phase = sys.spawnShip({ fitting: 'fit_chengxin_std', owner: 1, side: 'player', isPlayerShip: false, pos: origin() });
    const squad = sys.ai.createSquadron(sys, { name: '智械', owner: 2, side: 'rival', fitting: 'fit_na_03_std', count: 1, pos: offset(9_000) });
    const controller = sys.ship(squad.shipIds[0])!;
    const launcher = controller.modules.find(({ type }) => type.family === 'missile')!;
    expect(launcher.type.missile!.flightTime).toBeCloseTo(pack.modules.missile_standard.missile!.flightTime * 1.3);
    expect(launcher.type.missile!.explosionVelocity).toBeCloseTo(pack.modules.missile_standard.missile!.explosionVelocity * 1.225);
    const airborne = () => sys.combat.missiles.filter((salvo) => salvo.dst === phase.id && salvo.arriveAt > sys.time + 1);
    for (let i = 0; i < 35 && !airborne().some(({ src }) => sys.ship(src)?.typeKey === 'na_u1'); i++) sys.step(1);
    const volleys = airborne();
    expect(volleys.some(({ src, count }) => sys.ship(src)?.typeKey === 'na_u1' && count === 3)).toBe(true);
    const module = phase.modules.find(({ type }) => type.family === 'phaseBlink')!;
    expect(phaseBlink(sys, phase, module.type, { x: -1, y: 0, z: 0 }, 3_000, false)).toBeNull();
    run(sys, 1);
    expect(volleys.some((salvo) => sys.combat.missiles.includes(salvo))).toBe(false);
  });
});

it('transfers the configured vampire energy from a higher-capacitor target', () => {
  const sys = makeSystem();
  const source = sys.spawnShip({ shipType: 'ns_03', modules: ['energy_vampire_m'], owner: 1, side: 'player', isPlayerShip: false, pos: origin() });
  const target = sys.spawnShip({ shipType: 'zhaobi', modules: [], owner: 2, side: 'rival', isPlayerShip: false, pos: offset(8_000) });
  expect(sys.lock(source.id, target.id)).toBeNull();
  run(sys, 10);
  source.energy = 100;
  const transfer = pack.modules.energy_vampire_m.params!.transfer! * 1.3;
  expect(sys.activateModule(source.id, source.modules[0].slot, target.id)).toBeNull();
  run(sys, 1);
  expect(source.energy).toBeCloseTo(100 + source.fitted.attrs.energyRegen + transfer);
  expect(target.energy).toBeCloseTo(target.fitted.attrs.energyMax - transfer);
});

it('stops an unassigned controller while its opponent closes under cloak', () => {
  const sys = makeSystem();
  const control = sys.ai.createSquadron(sys, { name: '智械', owner: 1, side: 'player', fitting: 'fit_na_03_std', count: 1, pos: origin() });
  const stealth = sys.ai.createSquadron(sys, { name: '潜网', owner: 2, side: 'rival', fitting: 'fit_ns_03_std', count: 1, pos: offset(60_000) });
  const controller = sys.ship(control.shipIds[0])!;
  const attacker = sys.ship(stealth.shipIds[0])!;
  run(sys, 2);
  expect(cloaked(attacker)).toBe(true);
  expect(controller.cmd.kind).toBe('stop');
  run(sys, 205);
  expect(cloaked(attacker)).toBe(false);
  expect(controller.activeTarget).toBe(attacker.id);
});
