import { describe, expect, it } from 'vitest';
import { dist } from '@xj/shared/math/vec3';
import { buildSquad, resolveRound, type BSide, type BState } from '@xj/shared/formulas/battle';
import { battleStartPosition } from '@xj/shared/formulas/numericEngagement';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { mainWeapon } from '../src/ai/targetScore';
import { battleRoundRng } from '../src/battle/simulate';
import { cloaked } from '../src/space/cloak';
import { VOLLEY_DAMAGE } from '../src/space/combat';
import { craftOwnerShip } from '../src/space/craft';
import { phaseBlink, routeBlocksWeapon } from '../src/space/routeMechanics';
import { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, origin, pack, run, seededRng } from './helpers';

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

it('keeps missile range from a visible carrier while engaging its approaching craft', () => {
  const sys = new StarSystem({ ...lifengLayout(), anomalies: [], celestials: [] }, pack, seededRng(95502));
  const swarm = sys.ai.createSquadron(sys, { name: '虫群', side: 'player', owner: 1, fitting: 'fit_qianliya_std',
    count: 1, pos: battleStartPosition(60_000, 0, 0, 1), skillLevel: 3 });
  const control = sys.ai.createSquadron(sys, { name: '智械', side: 'rival', owner: 2, fitting: 'fit_na_03_std',
    count: 1, pos: battleStartPosition(60_000, 1, 0, 1), skillLevel: 3 });
  const mother = sys.ship(swarm.shipIds[0])!;
  const controller = sys.ship(control.shipIds[0])!;
  let trackedCraft = false;
  for (let second = 0; second < 200; second++) {
    sys.step(1);
    if (controller.activeTarget == null || craftOwnerShip(sys, controller.activeTarget) !== mother) continue;
    expect(controller.cmd).toMatchObject({ kind: 'keepRange', target: mother.id });
    trackedCraft = true;
  }
  expect(trackedCraft).toBe(true);
  expect(dist(controller.pos, mother.pos)).toBeLessThan(45_000);
  expect(mother.hp.shield).toBeLessThan(mother.hpMax.shield);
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
    const uavTypes = ['na_u1', 'na_u2'];
    const launchedBy = (typeKey: string) => airborne().some(({ src, count }) => sys.ship(src)?.typeKey === typeKey && count === 3);
    for (let i = 0; i < 35 && !uavTypes.every(launchedBy); i++) sys.step(1);
    const volleys = airborne();
    expect(uavTypes.every(launchedBy)).toBe(true);
    const module = phase.modules.find(({ type }) => type.family === 'phaseBlink')!;
    expect(phaseBlink(sys, phase, module.type, { x: -1, y: 0, z: 0 }, 3_000, false)).toBeNull();
    run(sys, 1);
    expect(volleys.some((salvo) => sys.combat.missiles.includes(salvo))).toBe(false);
  });

  it('uses the hull-adjusted phase evade cooldown for its next activation', () => {
    const sys = makeSystem();
    const phase = sys.spawnShip({ fitting: 'fit_chengxin_std', owner: 1, side: 'player', isPlayerShip: false, pos: origin(), skillLevel: 3 });
    const evade = phase.modules.find(({ type }) => type.family === 'phaseEvade')!;
    expect(sys.activateModule(phase.id, evade.slot)).toBeNull();
    run(sys, 34);
    const energy = phase.energy;
    expect(sys.activateModule(phase.id, evade.slot)).toBeNull();
    expect(energy - phase.energy).toBeCloseTo(phase.fitted.attrs.energyMax * 0.15);
    expect(routeBlocksWeapon(phase, sys.time)).toBe(true);
  });

  it('evades long turret volleys without breaking an enemy lock in a numeric engagement', () => {
    const side = (id: number, typeKey: string): BSide => ({
      label: '', waves: [],
      squads: [buildSquad(pack, { id, fleetId: id, ownerId: id, typeKey, count: 1 })!],
      forces: [{ fleetId: id, ownerId: id, commanderId: null, damageK: 1, hpK: 1, resist: 0,
        retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false }],
    });
    const state: BState = {
      round: 0, startDistance: 30_000, sides: [side(1, 'zhenyue'), side(2, 'chengxin')],
      events: [], kills: [], replay: [], damageByOwner: {}, ended: null,
    };
    const [gunship, phase] = state.sides.map((entry) => entry.squads[0]);
    const cannon = gunship.tactics!.modules.findIndex((module) => module.family === 'turret');
    for (let i = 0; i < 30 && !state.ended; i++) {
      const previousLock = gunship.engagement?.lockedAt;
      const previousCycle = gunship.engagement?.due[cannon] ?? 0;
      resolveRound(state, battleRoundRng(98804, state.round));
      if (phase.engagement?.evadeAt == null) continue;
      expect(previousLock).toBeDefined();
      expect(gunship.engagement?.lockedAt).toBe(previousLock);
      expect(gunship.engagement?.weaponLocks?.['2:0']).toBe(previousLock);
      resolveRound(state, battleRoundRng(98804, state.round));
      expect(gunship.engagement?.due[cannon]).toBeGreaterThan(previousCycle);
      expect(phase.engagement.evadeK).toBe(0.4);
      break;
    }
    expect(phase.engagement?.evadeAt).toBeDefined();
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

it('fires the swarm mothership missiles while staying outside a short turret’s range', () => {
  const sys = makeSystem();
  const squad = sys.ai.createSquadron(sys, { name: '虫群', owner: 1, side: 'player', fitting: 'fit_qianliya_std', count: 1, pos: origin() });
  const carrier = sys.ship(squad.shipIds[0])!;
  const defender = sys.spawnShip({ fitting: 'fit_jianbi_std', owner: 2, side: 'rival', isPlayerShip: false, pos: offset(40_000) });
  let fired = false;
  for (let i = 0; i < 120 && !fired; i++) {
    fired = sys.step(1).combat.some((event) => event.kind === 'missileVolley' && event.src === carrier.id && event.dst === defender.id);
  }
  expect(fired).toBe(true);
  const gun = defender.modules.find(({ type }) => type.family === 'turret')!.type;
  expect(dist(carrier.pos, defender.pos)).toBeGreaterThan(gun.optimal! + 2 * gun.falloff!);
});

it('sets mixed-loadout range by combined weapon output regardless of slot order', () => {
  const base = pack.fittings.fit_daiweina_std;
  const utilities = base.modules.filter((key) => key !== 'spore_sprayer_m');
  const runLoadout = (weapons: string[]) => {
    const mixed = { ...base, modules: [...weapons, ...utilities] };
    const sys = new StarSystem(makeSystem().layout, { ...pack, fittings: { ...pack.fittings, [mixed.key]: mixed } }, () => 0.5);
    const wing = sys.ai.createSquadron(sys, { name: '活体', owner: 1, side: 'player', fitting: mixed.key, count: 1, pos: origin() });
    const ship = sys.ship(wing.shipIds[0])!;
    sys.spawnShip({ fitting: 'fit_zhaobi_std', owner: 2, side: 'rival', isPlayerShip: false, pos: offset(30_000) });
    run(sys, 1);
    expect(ship.cmd.kind).toBe('orbit');
    return ship.cmd.kind === 'orbit' ? ship.cmd.radius : 0;
  };
  const shortPrimary = ['spine_launcher_m', 'spore_sprayer_m', 'spore_sprayer_m', 'spore_sprayer_m'];
  const longPrimary = ['spore_sprayer_m', 'spine_launcher_m', 'spine_launcher_m'];
  for (const [weapons, primary] of [[shortPrimary, 'spore_sprayer_m'], [longPrimary, 'spine_launcher_m']] as const) {
    const range = pack.modules[primary].optimal!;
    expect(runLoadout(weapons)).toBe(range);
    expect(runLoadout([...weapons].reverse())).toBe(range);
  }
});

it('chooses the usable gun when the higher-output gun is offline', () => {
  const sys = makeSystem();
  const ship = sys.spawnShip({
    shipType: 'daiweina', owner: 1, side: 'player', isPlayerShip: false, pos: origin(),
    modules: [
      { key: 'spore_sprayer_m', itemId: 1, index: 0, slotType: 'weapon', online: false, heatDamage: 0, superReadyWallAt: 0 },
      'spine_launcher_m',
    ],
  });
  expect(mainWeapon(ship)?.key).toBe('spine_launcher_m');
});
