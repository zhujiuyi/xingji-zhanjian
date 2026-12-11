import { battleCrewGrade, ROUND_S, type BState } from '@xj/shared/formulas/battle';
import { CREW_PERFORMANCE, pilotPerformance } from '@xj/shared/formulas/crew';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('starts the same battle with the same pilot range errors and performance in both combat modes', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(421), log: () => {}, now: () => clock });
  try {
    await game.start();
    const a = await makePlayer(game, '同一驾驶员甲');
    const b = await makePlayer(game, '同一驾驶员乙');
    const systemId = Object.values(map.systems).find((system) => system.faction === 'oseria')!.id;
    const fleet = (ownerId: number, types: string[]) => db.tx(async (q) => {
      const row = await insertFleet(q, { ownerId, name: '驾驶员对照编队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      for (const typeKey of types) await insertSquadron(q, { fleetId: row.id, typeKey, count: 2, at: clock });
      return row;
    });
    const attacking = await fleet(a.characterId, ['zhaobi', 'long_ji']);
    const defending = await fleet(b.characterId, ['qianliya']);
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [attacking], [defending], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 30_000;
    const system = game.universe.activate(systemId);
    const start = structuredClone(battle.saved.state) as BState;
    for (const side of start.sides) for (const squad of side.squads) expect(squad.ships.every((ship) => ship.rangeError == null)).toBe(true);

    clock += ROUND_S * 1_000;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const numeric = battle.saved.state.sides.map((side) => side.squads.flatMap((squad) => squad.ships.map((ship) => ship.rangeError!)));
    expect(numeric.map((values) => values.length)).toEqual([4, 2]);
    expect(new Set(numeric.flat()).size).toBe(6);
    const performance = battle.saved.state.sides.map((side) => side.squads.flatMap((squad) => squad.ships.map((ship) =>
      pilotPerformance(battleCrewGrade(squad, ship), { battleId: id, squadId: squad.id }, ship.battleSlot))));

    battle.saved.state = start;
    await battles.switchTo(battle, 'realtime');
    const live = [attacking, defending].map((fleet) => handoffOf(game).shipsOf(id, fleet.id).map((shipId) => system.ai.pilotRangeError(shipId)!));
    expect(live.map((values) => values.length)).toEqual([4, 2]);
    for (const [side, values] of live.entries()) {
      for (const [slot, value] of values.entries()) expect(value).toBeCloseTo(numeric[side][slot], 12);
    }
    // 单场发挥：实时舰船沿用数值结算按同一战斗、中队和舰槽得到的系数
    const livePerformance = [attacking, defending].map((fleet) => handoffOf(game).shipsOf(id, fleet.id).map((shipId) => system.ship(shipId)!.pilotPerformance!));
    for (const [side, values] of livePerformance.entries()) {
      for (const [slot, value] of values.entries()) {
        expect(value).toBeCloseTo(performance[side][slot], 12);
        expect(Math.abs(value - 1)).toBeLessThanOrEqual(CREW_PERFORMANCE.regular);
      }
    }
    expect(new Set(livePerformance.flat()).size).toBe(6);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    clock += ROUND_S * 1_000;
    await battles.tick();
    await battles.switchTo(battle, 'realtime');
    const continued = [attacking, defending].map((fleet) => handoffOf(game).shipsOf(id, fleet.id).map((shipId) => system.ai.pilotRangeError(shipId)!));
    expect(continued).toEqual(live);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
