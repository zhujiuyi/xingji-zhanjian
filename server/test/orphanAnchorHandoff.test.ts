import { PHASE_ANCHOR_KEY } from '@xj/shared/formulas/deployables';
import { ROUND_S } from '@xj/shared/formulas/battle';
import { numericPhaseAnchored } from '@xj/shared/formulas/numericEngagement';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { dealDamage } from '../src/space/combat';
import { craftOwnerShip, liveBattleCraft } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it.each([PHASE_ANCHOR_KEY, 'deploy_point_defense'])('keeps armed %s in the battle after its parent is destroyed', async (typeKey) => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [typeKey]: 1 } };
  const fixture = { ...pack, fittings: { ...pack.fittings, [fit.key]: fit } };
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack: fixture, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const attack = await makePlayer(game, '锚塔留守甲');
    const defend = await makePlayer(game, '锚塔留守乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const makeFleet = (ownerId: number, types: string[]) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '锚塔留守中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      for (const typeKey of types) await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: clock });
      return fleet;
    });
    const a = await makeFleet(attack.characterId, ['jianbi', 'zhenyue']);
    const b = await makeFleet(defend.characterId, ['chengxin']);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 30_000;
    for (const side of battle.saved.state.sides) for (const force of side.forces) force.retreatAt = 1;
    const host = battle.saved.state.sides[0].squads.find((q) => q.typeKey === 'jianbi')!;
    const sys = game.universe.activate(systemId);
    const active = () => sys.ships().filter((ship) => ship.typeKey === typeKey && ship.owner === attack.characterId);

    await battles.switchTo(battle, 'realtime');
    const parents = handoffOf(game).shipsOf(id, a.id);
    const parent = parents.map((id) => sys.ship(id)!).find((ship) => ship.typeKey === 'jianbi')!;
    const enemy = sys.ship(handoffOf(game).shipsOf(id, b.id)[0])!;
    for (let i = 0; i < 60; i++) {
      if (liveBattleCraft(sys, [parent.id]).some((unit) => unit.typeKey === typeKey && unit.armingS === 0)) break;
      sys.step(1);
    }
    const [deployment] = active();
    expect(active()).toHaveLength(1);
    expect(liveBattleCraft(sys, [parent.id])[0].armingS).toBe(0);
    expect(parents.some((id) => id !== parent.id && sys.ship(id))).toBe(true);
    expect(sys.ship(enemy.id)).toBeDefined();
    const position = { ...deployment.pos };
    const hp = { ...deployment.hp };

    dealDamage(sys, enemy, enemy.id, parent, { kin: 1_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
    sys.step(1);
    expect(sys.ship(parent.id)).toBeUndefined();
    expect(active().map((ship) => ship.id)).toEqual([deployment.id]);

    clock += 1_000;
    await battles.tick();
    expect(battle.mode).toBe('realtime');

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(host.ships).toHaveLength(0);
    const emplacement = host.emplacements?.find((unit) => unit.typeKey === typeKey);
    expect(emplacement?.ships).toHaveLength(1);
    expect(active()).toHaveLength(0);
    const [saved] = emplacement!.ships;
    const expiresAt = saved.deploymentExpiresAt!;
    const remaining = expiresAt - battle.saved.state.round * ROUND_S;
    expect(remaining).toBeCloseTo(7_200);
    if (typeKey === PHASE_ANCHOR_KEY) {
      expect(numericPhaseAnchored(battle.saved.state.sides[0], saved.position, expiresAt - 1)).toBe(true);
      expect(numericPhaseAnchored(battle.saved.state.sides[0], saved.position, expiresAt)).toBe(false);
    }

    clock += ROUND_S * 1_000;
    await battles.tick();
    const cycle = saved.pointDefenseAt == null ? undefined : saved.pointDefenseAt - battle.saved.state.round * ROUND_S;
    if (typeKey === 'deploy_point_defense') expect(cycle).toBeGreaterThanOrEqual(1);
    await battles.switchTo(battle, 'realtime');
    expect(active()).toHaveLength(1);
    expect(active()[0].pos).toEqual(position);
    expect(active()[0].hp).toEqual(hp);
    const author = craftOwnerShip(sys, active()[0].id)!;
    expect(sys.ship(author.id)).toBeUndefined();
    const [restored] = liveBattleCraft(sys, [author.id]);
    expect(restored.abandonInS).toBeCloseTo(remaining - ROUND_S);
    expect(restored.cycleInS).toBe(cycle);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(active()).toHaveLength(0);
    await battles.switchTo(battle, 'realtime');
    expect(active()).toHaveLength(1);
    expect(active()[0].pos).toEqual(position);
    expect(active()[0].hp).toEqual(hp);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
