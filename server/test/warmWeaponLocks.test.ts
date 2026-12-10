import { dist } from '@xj/shared/math/vec3';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import type { ShipEntity } from '../src/space/entity';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('restores each hull’s genuinely acquired and pending weapon targets on a warm round trip', async () => {
  let clock = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => clock });
  try {
    await game.start();
    const owner = await makePlayer(game, '锁定交接甲');
    const enemy = await makePlayer(game, '锁定交接乙');
    const systemId = Object.values(map.systems).find((entry) => entry.faction === 'yaoguang')!.id;
    const fleet = (ownerId: number, typeKey: string) => db.tx(async (q) => {
      const fleet = await insertFleet(q, { ownerId, name: '锁定交接中队', systemId, stationId: null, at: clock, rentPaidUntil: clock + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 2, at: clock });
      return fleet;
    });
    const a = await fleet(owner.characterId, 'long_ji');
    const b = await fleet(enemy.characterId, 'jianbi');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 30_000;
    const sys = game.universe.activate(systemId);
    const ids = (fleetId: number) => handoffOf(game).shipsOf(id, fleetId);
    await battles.switchTo(battle, 'realtime');
    const [first, second] = ids(a.id).map((id) => sys.ship(id)!);
    const [left, right] = ids(b.id).map((id) => sys.ship(id)!);
    expect(dist(first.pos, second.pos)).toBeGreaterThan(1_000);
    expect(dist(left.pos, right.pos)).toBeGreaterThan(1_000);
    const holdFormation = (ships: [ShipEntity, ShipEntity, ShipEntity, ShipEntity]) => {
      for (const ship of [ships[0], ships[2]]) {
        expect(sys.ai.order(sys, ship.owner!, [ship.squadronId!], { kind: 'moveTo', pos: ship.pos }, false)).toBeNull();
      }
      for (const ship of ships) expect(sys.setSpeed(ship.id, 0)).toBeNull();
    };
    holdFormation([first, second, left, right]);

    expect(sys.lock(first.id, right.id)).toBeNull();
    const firstWait = first.locks[0].doneAt - sys.time;
    for (let remaining = firstWait; remaining > 0; remaining -= 0.5) sys.step(0.5);
    expect(sys.setActiveTarget(first.id, right.id)).toBeNull();
    const missile = first.modules.find((module) => module.type.family === 'missile')!;
    expect(sys.activateModule(first.id, missile.slot, right.id)).toBeNull();
    expect(sys.lock(second.id, left.id)).toBeNull();
    sys.step(0.5);
    const hold = second.locks[0].doneAt - sys.time;
    const waited = sys.time - second.locks[0].startedAt;
    expect(hold).toBeGreaterThan(0);
    expect(waited).toBeCloseTo(0.5);
    expect(missile.targetId).toBe(right.id);
    const firing = first.modules.filter((module) => module.active && !module.stopping).map((module) => module.slot);
    expect(firing).toContain(missile.slot);
    expect(second.activeTarget).toBeNull();

    clock += NO_PLAYER_MS + 1;
    await battles.tick();
    expect(battle.mode).toBe('numeric');
    const round = battle.saved.state.round;
    sys.step(1.25);
    await battles.switchTo(battle, 'realtime');
    expect(battle.saved.state.round).toBe(round);
    const [one, two] = ids(a.id).map((id) => sys.ship(id)!);
    const [newLeft, newRight] = ids(b.id).map((id) => sys.ship(id)!);
    expect(one.locks.map((lock) => lock.targetId)).toEqual([newRight.id]);
    expect(one.locks[0].doneAt).toBeLessThanOrEqual(sys.time);
    expect(one.activeTarget).toBe(newRight.id);
    expect(one.modules.filter((module) => module.active).map((module) => [module.slot, module.targetId]))
      .toEqual(firing.map((slot) => [slot, newRight.id]));
    expect(two.locks.map((lock) => lock.targetId)).toEqual([newLeft.id]);
    expect(two.locks[0].doneAt - sys.time).toBeCloseTo(hold);
    expect(sys.time - two.locks[0].startedAt).toBeCloseTo(waited);
    expect(two.activeTarget).toBeNull();
    expect(two.modules.some((module) => module.active)).toBe(false);

    holdFormation([one, two, newLeft, newRight]);
    sys.step(hold / 2);
    expect(two.activeTarget).toBeNull();
    sys.step(hold / 2 + 0.01);
    expect(two.activeTarget).toBe(newLeft.id);
  } finally {
    await game.shutdown();
    await db.close();
  }
});
