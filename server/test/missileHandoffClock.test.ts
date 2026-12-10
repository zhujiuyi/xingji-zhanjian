import { ROUND_S } from '@xj/shared/formulas/battle';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('keeps a live missile’s final half-second through a numeric round trip', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const owner = await makePlayer(game, '交接飞弹甲');
    const enemy = await makePlayer(game, '交接飞弹乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '飞弹时钟中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: clock });
      return fleet;
    });
    const a = await fleet(owner.characterId, 'long_ji');
    const b = await fleet(enemy.characterId, 'jianbi');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    const state = battle.saved.state;
    state.startDistance = 30_000;
    const sys = game.universe.activate(systemId);
    const source = () => handoffOf(game).shipsOf(id, a.id)[0];
    const target = () => handoffOf(game).shipsOf(id, b.id)[0];
    const flights = () => sys.combat.missiles.filter((missile) => missile.src === source() && missile.dst === target());

    await battles.switchTo(battle, 'realtime');
    for (let i = 0; i < 30 && !flights().length; i++) sys.step(1);
    expect(flights().length).toBeGreaterThan(0);
    const first = Math.min(...flights().map((missile) => missile.arriveAt));
    while (first - sys.time > 1.5) sys.step(1);
    sys.step(first - sys.time - 0.5);
    expect(flights().some((missile) => missile.arriveAt - sys.time === 0.5)).toBe(true);

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const attacker = state.sides[0].squads[0];
    const defender = state.sides[1].squads[0];
    const saved = state.missiles!.filter((missile) => missile.from === attacker.id && missile.to === defender.id);
    expect(Math.min(...saved.map((missile) => missile.at - state.round * ROUND_S))).toBeCloseTo(0.5);

    await battles.switchTo(battle, 'realtime');
    expect(Math.min(...flights().map((missile) => missile.arriveAt - sys.time))).toBeCloseTo(0.5);
    const landed = (dt: number) => sys.step(dt).combat.some((event) =>
      event.kind === 'missileHit' && event.src === source() && event.dst === target());
    expect(landed(0.25)).toBe(false);
    expect(landed(0.25)).toBe(true);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
