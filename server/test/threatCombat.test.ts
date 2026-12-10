import { describe, expect, it } from 'vitest';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { dealDamage } from '../src/space/combat';
import { isShip, isStructure } from '../src/space/entity';
import { StarSystem } from '../src/space/starSystem';
import { makeSystem, offset, origin, pack, run, spawnPlayer } from './helpers';

const force = (kin: number) => ({ kin, therm: 0, exp: 0, cor: 0 });

function spawnThreat(sys: StarSystem, key: string, x: number, tier = 3) {
  const home = offset(x);
  return sys.get(sys.threats.spawn(sys, key, 1, home, { home, siteId: null, tier })[0])!;
}

describe('实时原住威胁', () => {
  it('spawns mixed private waves with the real factions and a destroyable fixed mission target', () => {
    const sys = makeSystem(() => 0);
    const player = spawnPlayer(sys, 'fit_spear_std', origin(), 1);
    const { siteId } = sys.sites.spawnMissionSite(sys, origin(), {
      name: '遗迹据点', privateTo: 1, tier: 4, withTarget: true, targetName: '指定据点炮台',
      waves: [[{ npc: 'npc_keeper_weave_turret', count: 1 }, { npc: 'npc_swarm_spore', count: 5 }]],
    });
    sys.step(1);

    const target = sys.get(sys.sites.targetEntityIds(siteId)[0]);
    expect(isStructure(target)).toBe(true);
    if (!isStructure(target)) throw new Error('首个任务目标应是固定炮台');
    expect(target).toMatchObject({ name: '指定据点炮台', visual: pack.npcs.npc_keeper_weave_turret.visual, privateTo: 1 });
    expect(target.threat?.npc.group).toBe('keeper');
    expect(sys.standingOf(target, 1)).toBe('hostile');
    const spores = sys.ships().filter((ship) => ship.npcKey === 'npc_swarm_spore');
    expect(spores).toHaveLength(5);
    expect(spores.every((ship) => ship.side === 'swarm' && ship.privateTo === 1 && ship.visual === pack.npcs.npc_swarm_spore.visual)).toBe(true);
    expect(sys.ai.info(1).find((squadron) => squadron.side === 'swarm')?.shipIds).toHaveLength(5);
    expect(sys.ai.info(2)).toEqual([]);

    const escorts = sys.ai.createSquadron(sys, { name: '友军护卫', owner: 1, side: 'player', fitting: 'fit_spear_std', count: 1, pos: offset(6_000) });
    expect(sys.ai.order(sys, 1, [escorts.id], { kind: 'attack', targetId: target.id })).toBeNull();
    run(sys, 12);
    expect(target.hp.shield).toBeLessThan(target.hpMax.shield);
    sys.structures.damage(sys, player, player.id, target, force(1_000_000), new Set());
    const result = sys.step(1);
    expect(result.kills.find((kill) => kill.shipId === target.id)?.threat).toMatchObject({
      npcKey: 'npc_keeper_weave_turret', tier: 4, siteId, explorationBoss: false,
      bounties: [expect.objectContaining({ charId: 1 })],
    });
    expect(sys.sites.targetEntityIds(siteId)).toEqual([]);
    expect(sys.sites.has(siteId)).toBe(true);
  });

  it('shares a native bounty with a hired ship owner and a player who repairs a teammate', () => {
    const sys = new StarSystem(lifengLayout(), pack, () => 0, { rewardBand: () => 'null' });
    const player = spawnPlayer(sys, 'fit_spear_std', origin(), 1);
    const hired = sys.spawnShip({ fitting: 'fit_longji_std', side: 'player', owner: 3, isPlayerShip: false, pos: offset(700) });
    const healer = sys.spawnShip({ shipType: 'qicheng', modules: ['remote_shield_s'], side: 'player', owner: 2, isPlayerShip: true, pos: offset(500) });
    const enemy = spawnThreat(sys, 'npc_keeper_sentry', 4_000);
    if (!isShip(enemy)) throw new Error('哨卫应是舰船');
    dealDamage(sys, enemy, enemy.id, player, force(130), new Set());
    expect(sys.lock(healer.id, player.id)).toBeNull();
    expect(sys.lock(hired.id, enemy.id)).toBeNull();
    run(sys, 8);
    expect(sys.activateModule(healer.id, 0, player.id)).toBeNull();
    const launcher = hired.modules.find((module) => module.type.family === 'missile')!;
    expect(sys.activateModule(hired.id, launcher.slot, enemy.id)).toBeNull();
    sys.step(1);
    sys.removeEntity(hired.id);
    run(sys, 6);
    dealDamage(sys, player, player.id, enemy, force(1_000_000), new Set());
    const kill = sys.step(1).kills.find((record) => record.shipId === enemy.id)!;
    expect(kill.attackers).toEqual(expect.arrayContaining([
      expect.objectContaining({ charId: 1, damage: expect.any(Number) }),
      expect.objectContaining({ charId: 2, damage: 0, repair: expect.any(Number) }),
      expect.objectContaining({ charId: 3, damage: expect.any(Number) }),
    ]));
    expect(kill.attackers.find((attacker) => attacker.charId === 2)?.repair).toBeGreaterThan(0);
    expect(kill.threat?.rewardMultiplier).toBe(1.5);
    expect(kill.threat?.bounties.map(({ charId }) => charId).sort()).toEqual([1, 2, 3]);
    expect(kill.threat?.bounties.reduce((total, b) => total + b.amount, 0)).toBe(Math.round(enemy.bounty * 1.5));
  });

  it('regenerates a wounded carapace by its configured armor points per second', () => {
    const sys = makeSystem(() => 0);
    const player = spawnPlayer(sys, 'fit_spear_std', origin(), 1);
    const carapace = spawnThreat(sys, 'npc_swarm_carapace', 4_000, 2);
    if (!isShip(carapace)) throw new Error('甲背兽应是舰船');

    dealDamage(sys, player, player.id, carapace, force(4_800), new Set());
    const damagedArmor = carapace.hp.armor;
    expect(damagedArmor).toBeLessThan(carapace.hpMax.armor - 100);

    sys.threats.afterCombat(sys, 2);
    expect(carapace.hp.armor).toBeCloseTo(damagedArmor + 100);
  });

  it('uses a real repair module and a real tackle module on their assigned targets', () => {
    const sys = makeSystem(() => 0);
    const player = spawnPlayer(sys, 'fit_spear_std', origin(), 1);
    const sentry = spawnThreat(sys, 'npc_keeper_sentry', 2_000);
    const mender = spawnThreat(sys, 'npc_keeper_mender', 2_500);
    const tackler = spawnThreat(sys, 'npc_waylayer', 3_500);
    if (!isShip(sentry) || !isShip(mender) || !isShip(tackler)) throw new Error('战术单位应是舰船');
    sentry.hp.shield = sentry.hpMax.shield * 0.3;
    run(sys, 12);
    expect(mender.modules.find((module) => module.type.family === 'remoteShield' && module.targetId === sentry.id)?.active).toBe(true);
    expect(player.scrambled?.points).toBeGreaterThan(0);
  });

  it('lets a wounded pirate boss escape by warp without recording a kill', () => {
    const sys = makeSystem(() => 0);
    spawnPlayer(sys, 'fit_spear_std', origin(), 1);
    const boss = spawnThreat(sys, 'npc_red_beak', 4_000, 4);
    if (!isShip(boss)) throw new Error('赤鸦首领应是舰船');
    for (const layer of ['shield', 'armor', 'structure'] as const) boss.hp[layer] *= 0.2;
    let warped = false;
    for (let i = 0; i < 120 && sys.get(boss.id); i++) {
      const step = sys.step(1);
      warped ||= boss.warp != null;
      expect(step.kills.some((kill) => kill.shipId === boss.id)).toBe(false);
    }
    expect(warped).toBe(true);
    expect(sys.get(boss.id)).toBeUndefined();
    expect(sys.wallets.size).toBe(0);
  });

  it('applies fortress alert, a boss pulse and health-based reinforcements to real entities', () => {
    const sys = makeSystem(() => 0);
    const player = spawnPlayer(sys, 'fit_longji_std', origin(), 1);
    const turret = spawnThreat(sys, 'npc_keeper_weave_turret', 2_000, 4);
    const boss = spawnThreat(sys, 'npc_ember_deacon', 5_000, 5);
    const colossus = spawnThreat(sys, 'npc_keeper_awakened_colossus', 5_000, 5);
    if (!isStructure(turret) || !isShip(boss) || !isShip(colossus)) throw new Error('首领或炮台未按配置生成');
    const alert = turret.threat!.npc.tactics!.alert!;
    for (let count = 0; count < alert.threshold; count++) sys.threats.noteActivity(sys, player.pos, 1);
    expect(turret.threat!.alerted).toBe(true);
    expect(sys.ships().some((ship) => alert.wave.some((entry) => entry.npc === ship.npcKey))).toBe(true);

    const summon = boss.threat!.npc.tactics!.summon!;
    for (const layer of ['shield', 'armor', 'structure'] as const) boss.hp[layer] *= summon.hpBelow! / 2;
    sys.step(1);
    expect(boss.threat!.summonCount).toBe(1);
    for (const entry of summon.wave) expect(sys.ships().filter((ship) => ship.npcKey === entry.npc)).toHaveLength(entry.count);

    colossus.threat!.nextPulseAt = sys.time;
    const shield = player.hp.shield;
    sys.step(1);
    expect(player.hp.shield).toBeLessThan(shield);
  });
});
