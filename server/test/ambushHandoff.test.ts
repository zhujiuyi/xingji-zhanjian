import { ROUND_S } from '@xj/shared/formulas/battle';
import { MsgType } from '@xj/shared/protocol/messages';
import { expect, it } from 'vitest';
import { battlesOf, handoffOf, NO_PLAYER_MS } from '../src/battle/index';
import { openDb } from '../src/db/db';
import { GameServer } from '../src/game';
import { insertFleet, insertSquadron } from '../src/military/fleetRepo';
import { cloaked, cloakLockDelay } from '../src/space/cloak';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

it('lands a concealed numeric hull and keeps the reveal delay on a later handoff', async () => {
  let time = Date.UTC(2026, 11, 13, 12);
  const db = await openDb({ kind: 'pglite', dataDir: null });
  const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(3), log: () => {}, now: () => time });
  let client: TestClient | undefined;
  try {
    const port = await game.start();
    const owner = await makePlayer(game, '潜行交接甲');
    const enemy = await makePlayer(game, '潜行交接乙');
    const home = await game.characterOf(owner.characterId);
    const systemId = map.stations[home.clone_base_station_id].systemId;
    const makeFleet = (ownerId: number, typeKey: string) => db.tx(async q => {
      const fleet = await insertFleet(q, { ownerId, name: '潜行交接', systemId, stationId: null, at: time, rentPaidUntil: time + 86_400_000 });
      await insertSquadron(q, { fleetId: fleet.id, typeKey, count: 1, at: time });
      return fleet;
    });
    const a = await makeFleet(owner.characterId, 'ns_03');
    const b = await makeFleet(enemy.characterId, 'qianliya');
    const battles = battlesOf(game);
    const id = (await battles.openBattle(systemId, [a], [b], { label: '守方', squads: [] }))!;
    const battle = battles.live.get(id)!;
    battle.saved.state.startDistance = 60_000;
    const q = battle.saved.state.sides[0].squads[0];
    time += ROUND_S * 1_000;
    await battles.tick();
    expect(q.engagement?.ambush).toBeDefined();
    expect(q.engagement?.ambush?.revealedAt).toBeUndefined();
    expect(battle.mode).toBe('numeric');

    client = await TestClient.connect(port, owner.username, owner.password);
    await client.waitFor(f => f.type === MsgType.Welcome);
    expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
    await battles.tick();
    expect(battle.mode).toBe('realtime');
    const sys = game.universe.systems.get(systemId)!;
    const hull = (fleetId: number) => sys.ship(handoffOf(game).shipsOf(id, fleetId)[0])!;
    expect(cloaked(hull(a.id))).toBe(true);
    const cloak = hull(a.id).modules.find(m => m.type.family === 'coherentCloak')!;
    expect(cloak.active).toBe(true);
    expect(hull(a.id).locks).toHaveLength(0);
    expect(sys.lock(hull(b.id).id, hull(a.id).id)?.code).toBe('ILLEGAL_TARGET');

    client.close();
    client = undefined;
    for (let i = 0; i < 50 && game.sessions.has(owner.characterId); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(game.sessions.has(owner.characterId)).toBe(false);
    const toNumeric = async () => {
      time += NO_PLAYER_MS + 1;
      await battles.tick();
      expect(battle.mode).toBe('numeric');
    };
    await toNumeric();
    expect(q.engagement?.ambush).toBeDefined();
    expect(q.engagement?.ambush?.revealedAt).toBeUndefined();
    await battles.switchTo(battle, 'realtime');
    expect(cloaked(hull(a.id))).toBe(true);

    for (let i = 0; i < 240 && cloaked(hull(a.id)); i++) sys.step(1);
    expect(cloaked(hull(a.id))).toBe(false);
    const remaining = cloakLockDelay(hull(a.id), sys.time);
    expect(remaining).toBeGreaterThan(0);
    await toNumeric();
    expect(q.engagement?.ambush?.revealedAt).toBeDefined();
    await battles.switchTo(battle, 'realtime');
    const restored = hull(a.id);
    expect(cloaked(restored)).toBe(false);
    expect(cloakLockDelay(restored, sys.time)).toBeCloseTo(remaining);
    expect(sys.lock(restored.id, hull(b.id).id)?.code).toBe('ON_COOLDOWN');
    sys.step(remaining);
    expect(cloakLockDelay(restored, sys.time)).toBe(0);
    expect(sys.lock(restored.id, hull(b.id).id)).toBeNull();
  } finally {
    client?.close();
    await game.shutdown();
    await db.close();
  }
});
