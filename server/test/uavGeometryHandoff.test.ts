import { ROUND_S } from '@xj/shared/formulas/battle';
import { add, dist, sub, type Vec3 } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { battleAnchor } from '../src/battle/handoff';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { craftView, liveBattleCraft } from '../src/space/craft';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('continues an observed pair of UAV flights at their positions through numeric resolution', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const owner = await makePlayer(game, '无人舰位甲');
    const enemy = await makePlayer(game, '无人舰位乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string, count: number) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '无人舰交接', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count, at: clock });
      return fleet;
    });
    const a = await fleet(owner.characterId, 'na_03', 2);
    const b = await fleet(enemy.characterId, 'jianbi', 1);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    state.startDistance = 45_000;
    const sys = game.universe.activate(systemId);
    const anchor = battleAnchor(sys.layout);
    const parents = () => handoffOf(game).shipsOf(id, a.id);
    const live = () => parents().map((parent) => liveBattleCraft(sys, [parent]).find((unit) => unit.typeKey === 'na_u1'));
    const uavsAttacking = () => parents().length === 2 && parents().every((parent) => {
      const ship = sys.ship(parent)!;
      const craft = craftView(sys, ship, [], 0).active.find((flight) => flight.typeKey === 'na_u1' && flight.mode === 'attacking');
      return !!craft && dist(ship.pos, sys.ship(craft.id)!.pos) > 4_000;
    });
    const numeric = () => state.sides[0].squads[0].ships.map((ship) => ship.aircraft!.flights.find((flight) => flight.typeKey === 'na_u1')!);
    const equalPosition = (a: Vec3, b: Vec3) => expect(dist(a, b)).toBeLessThan(1e-5);
    await battles.switchTo(battle, 'realtime');
    for (let i = 0; i < 40 && !uavsAttacking(); i++) sys.step(1);
    expect(uavsAttacking()).toBe(true);
    const before = live().map((unit) => unit!);
    expect(dist(before[0].position, before[1].position)).toBeGreaterThan(100);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const captured = numeric().map((flight) => flight.position);
    expect(captured.every((pos) => !!pos)).toBe(true);
    for (const [i, pos] of captured.entries()) equalPosition(pos!, sub(before[i].position, anchor));

    clock += ROUND_S * 1_000;
    await battles.tick();
    const advanced = numeric().map((flight) => flight.position!);
    expect(dist(advanced[0], captured[0]!)).toBeGreaterThan(500);
    equalPosition(sub(advanced[1], advanced[0]), sub(captured[1]!, captured[0]!));
    expect(state.sides[0].squads[0].ships.map(({ aircraft }) => aircraft!.reserve.na_u1)).toEqual([0, 0]);

    await battles.switchTo(battle, 'realtime');
    const restored = live().map((unit) => unit!);
    expect(restored).toHaveLength(2);
    for (const [i, flight] of restored.entries()) {
      expect(flight.parentId).toBe(parents()[i]);
      expect(flight.surviving).toBe(before[i].surviving);
      expect(flight.hp).toEqual(before[i].hp);
      equalPosition(flight.position, add(anchor, advanced[i]));
    }
  } finally {
    await game.shutdown();
    await db.close();
  }
});
