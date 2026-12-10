import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { dealDamage } from '../src/space/combat';
import { craftView, liveBattleCraft } from '../src/space/craft';
import { isLocked } from '../src/space/targeting';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('restores the same active subcraft groups on the same-round return to realtime', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '子舰交接甲');
    const b = await makePlayer(game, '子舰交接乙');
    const systemId = Object.values(map.systems).find((system) => system.faction === 'oseria')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId, name: '子舰交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: row.id, typeKey, count: 1, at: clock });
      return row;
    });
    const first = await fleet(a.characterId, 'qianliya');
    const second = await fleet(b.characterId, 'zhaobi');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [first], [second], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 30_000;
    for (const side of battle.saved.state.sides) for (const force of side.forces) force.retreatAt = 1;
    const sys = game.universe.activate(systemId);
    const ship = (fleetId: number) => sys.ship(handoffOf(game).shipsOf(id, fleetId)[0])!;
    const groups = () => liveBattleCraft(sys, [ship(first.id).id]).filter((unit) => unit.kind === 'subcraft');

    await battles.switchTo(battle, 'realtime');
    for (let i = 0; i < 100; i++) {
      if (groups().length === 2 && groups().reduce((count, unit) => count + unit.surviving, 0) === 8
        && groups().every((unit) => dist(unit.position, ship(first.id).pos) > 5_000)) break;
      sys.step(1);
    }
    expect(groups().map((unit) => unit.surviving)).toEqual([5, 3]);
    const endangered = craftView(sys, ship(first.id), [], 0).active.find((unit) => unit.kind === 'subcraft')!;
    const defender = ship(second.id);
    expect(sys.lock(defender.id, endangered.id)).toBeNull();
    for (let i = 0; i < 18 && !isLocked(sys, defender, endangered.id); i++) sys.step(1);
    expect(isLocked(sys, defender, endangered.id)).toBe(true);
    expect(sys.setActiveTarget(defender.id, endangered.id)).toBeNull();
    dealDamage(sys, defender, defender.id, sys.ship(endangered.id)!, { kin: 300, therm: 0, exp: 0, cor: 0 }, new Set());
    const before = groups();
    expect(before[0].hp.armor).toBeLessThan(750);
    expect(dist(before[0].position, ship(first.id).pos)).toBeGreaterThan(5_000);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    expect(sys.ships().filter((unit) => unit.typeKey === 'subcraft')).toHaveLength(0);
    await battles.switchTo(battle, 'realtime');
    const after = groups();
    expect(after).toHaveLength(2);
    for (const [i, unit] of after.entries()) {
      expect(unit.surviving).toBe(before[i].surviving);
      expect(unit.hp).toEqual(before[i].hp);
      expect(dist(unit.position, before[i].position)).toBeLessThan(1e-5);
    }
    const target = craftView(sys, ship(first.id), [], 0).active.find((unit) => unit.kind === 'subcraft')!;
    const returned = ship(second.id);
    expect(isLocked(sys, returned, target.id)).toBe(true);
    expect(returned.activeTarget).toBe(target.id);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
