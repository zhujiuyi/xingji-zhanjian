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

it('keeps an armed deployment in the battle when its original parent is destroyed', async () => {
  const fit = { ...pack.fittings.fit_jianbi_std, bays: { [PHASE_ANCHOR_KEY]: 1 } };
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
    const active = () => sys.ships().find((ship) => ship.typeKey === PHASE_ANCHOR_KEY && ship.owner === attack.characterId);

    await battles.switchTo(battle, 'realtime');
    const parents = handoffOf(game).shipsOf(id, a.id);
    const parent = parents.map((id) => sys.ship(id)!).find((ship) => ship.typeKey === 'jianbi')!;
    const enemy = sys.ship(handoffOf(game).shipsOf(id, b.id)[0])!;
    for (let i = 0; i < 60; i++) {
      if (liveBattleCraft(sys, [parent.id]).some((unit) => unit.typeKey === PHASE_ANCHOR_KEY && unit.armingS === 0)) break;
      sys.step(1);
    }
    const anchor = active()!;
    expect(anchor).toBeDefined();
    expect(liveBattleCraft(sys, [parent.id])[0].armingS).toBe(0);
    expect(parents.some((id) => id !== parent.id && sys.ship(id))).toBe(true);
    expect(sys.ship(enemy.id)).toBeDefined();
    const position = { ...anchor.pos };
    const hp = { ...anchor.hp };

    dealDamage(sys, enemy, enemy.id, parent, { kin: 1_000_000, therm: 0, exp: 0, cor: 0 }, new Set());
    sys.step(1);
    expect(sys.ship(parent.id)).toBeUndefined();
    expect(active()?.id).toBe(anchor.id);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(host.ships).toHaveLength(0);
    expect(host.emplacements?.[0].ships).toHaveLength(1);
    expect(active()).toBeUndefined();
    const [saved] = host.emplacements![0].ships;
    const expiresAt = saved.deploymentExpiresAt!;
    const remaining = expiresAt - battle.saved.state.round * ROUND_S;
    expect(remaining).toBeCloseTo(7_200);
    expect(numericPhaseAnchored(battle.saved.state.sides[0], saved.position, expiresAt - 1)).toBe(true);
    expect(numericPhaseAnchored(battle.saved.state.sides[0], saved.position, expiresAt)).toBe(false);

    clock += ROUND_S * 1_000;
    await battles.tick();
    await battles.switchTo(battle, 'realtime');
    expect(active()?.pos).toEqual(position);
    expect(active()?.hp).toEqual(hp);
    const author = craftOwnerShip(sys, active()!.id)!;
    expect(sys.ship(author.id)).toBeUndefined();
    expect(liveBattleCraft(sys, [author.id])[0].abandonInS).toBeCloseTo(remaining - ROUND_S);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(active()).toBeUndefined();
    await battles.switchTo(battle, 'realtime');
    expect(active()?.pos).toEqual(position);
    expect(active()?.hp).toEqual(hp);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
