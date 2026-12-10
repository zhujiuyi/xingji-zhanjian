import { ROUND_S } from '@xj/shared/formulas/battle';
import { PHASE_ANCHOR_KEY } from '@xj/shared/formulas/deployables';
import { numericPhaseAnchored } from '@xj/shared/formulas/numericEngagement';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { liveBattleCraft, npcDeploymentStock, phaseAnchored } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('carries a phase anchor through a warm handoff with its real remaining arming time', async () => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { deploy_light_turret: 1, deploy_phase_anchor: 1 } };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: fixture, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const attack = await makePlayer(game, '锚塔交接甲');
    const defend = await makePlayer(game, '锚塔交接乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const makeFleet = async (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '相位交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: clock });
      return fleet;
    });
    const a = await makeFleet(attack.characterId, 'jianbi');
    const b = await makeFleet(defend.characterId, 'chengxin');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    clock += ROUND_S * 1000;
    await battles.tick();
    const tower = state.sides[0].squads[0].emplacements![0];
    expect(tower.typeKey).toBe('deploy_phase_anchor');

    const sys = game.universe.activate(systemId);
    await battles.switchTo(battle, 'realtime');
    const landing = handoffOf(game);
    const phaseId = landing.shipsOf(id, b.id)[0];
    const turretId = landing.shipsOf(id, a.id)[0];
    sys.setSpeed(phaseId, 0);
    sys.setSpeed(turretId, 0);
    const phase = sys.ship(phaseId)!;
    expect(phaseAnchored(sys, phase)).toBe(false);
    const arming = Math.ceil(tower.deployReadyAt! - state.round * ROUND_S);
    for (let i = 0; i < arming; i++) sys.step(1);
    expect(phaseAnchored(sys, phase)).toBe(true);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const h = state.sides[1].squads[0].ships[0];
    expect(numericPhaseAnchored(state.sides[0], h.position, state.round * ROUND_S)).toBe(true);
  } finally {
    await game.shutdown();
    await db.close();
  }
});

it('returns a phase anchor launched by a realtime fleet to the same owner, position and arming cycle', async () => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [PHASE_ANCHOR_KEY]: 2 } };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: fixture, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const attacker = await makePlayer(game, '实时布锚甲');
    const defender = await makePlayer(game, '实时布锚乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const makeFleet = (ownerId: number, typeKey: string, count = 1) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '实时布锚中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count, at: clock });
      return fleet;
    });
    const a = await makeFleet(attacker.characterId, 'jianbi', 2);
    const b = await makeFleet(defender.characterId, 'chengxin');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const squad = battle.saved.state.sides[0].squads[0];
    const sys = game.universe.activate(systemId);
    const active = () => sys.ships().filter((ship) => ship.typeKey === PHASE_ANCHOR_KEY && ship.owner === attacker.characterId);
    const parents = () => handoffOf(game).shipsOf(id, a.id);
    const stock = () => parents().map((id) => npcDeploymentStock(sys.ship(id)!, PHASE_ANCHOR_KEY));
    await battles.switchTo(battle, 'realtime');
    expect(squad.emplacements).toBeUndefined();
    expect(active()).toHaveLength(0);
    expect(stock()).toEqual([2, 2]);
    // 第一艘正在移动，只有第二艘留在原处开始架设。
    sys.ship(parents()[0])!.vel = { x: 100, y: 0, z: 0 };
    for (let i = 0; i < 30 && !active().length; i++) sys.step(1);
    expect(active()).toHaveLength(1);
    const [anchor] = active();
    anchor.hp.shield -= 280;
    anchor.hp.armor -= 310;
    const [launched] = liveBattleCraft(sys, parents());
    expect(launched.parentId).toBe(parents()[1]);
    expect(stock()).toEqual([2, 1]);
    expect(launched.armingS).toBeGreaterThan(ROUND_S);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(squad.emplacements).toHaveLength(1);
    expect(squad.emplacements![0].ships).toHaveLength(1);
    expect(active()).toHaveLength(0);

    clock += ROUND_S * 1_000;
    await battles.tick();
    await battles.switchTo(battle, 'realtime');
    expect(active()).toHaveLength(1);
    const [restored] = liveBattleCraft(sys, parents());
    expect(restored.parentId).toBe(parents()[1]);
    expect(stock()).toEqual([2, 1]);
    expect(restored.position).toEqual(launched.position);
    expect(restored.hp).toEqual(launched.hp);
    expect(restored.armingS).toBeCloseTo(launched.armingS - ROUND_S);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(active()).toHaveLength(0);
    await battles.switchTo(battle, 'realtime');
    expect(active()).toHaveLength(1);
    expect(liveBattleCraft(sys, parents())).toEqual([{ ...restored, parentId: parents()[1] }]);
    expect(stock()).toEqual([2, 1]);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
