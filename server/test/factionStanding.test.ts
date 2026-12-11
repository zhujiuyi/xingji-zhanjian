import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip } from '../src/db/repos/shipRepo';
import { addBalance } from '../src/db/repos/walletRepo';
import { factionOf } from '../src/faction/index';
import { GameServer } from '../src/game';
import { dealDamage } from '../src/space/combat';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

let clock = Date.UTC(2026, 11, 12, 12);
let db: Db;
let game: GameServer;
let port: number;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, now: () => clock, rng: seededRng(17), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('势力声望与亡国加成', () => {
  it('uses standing in station services, docking, live combat and NPC patrols', async () => {
    const traveler = await makePlayer(game, '边境访客', 'yaoguang');
    const charId = traveler.characterId;
    const faction = factionOf(game).service;
    const station = Object.values(map.stations).find((site) => site.ownerFaction === 'xuanqiong' && !map.systems[site.systemId].isNewbie
      && pack.stations[site.stationType]?.services.includes('insurance'))!;
    await db.query(`update ship set system_id=$2, station_id=$3 where pilot_character_id=$1`, [charId, station.systemId, station.id]);
    await db.tx((q) => faction.changeStanding(q, charId, 'xuanqiong', () => -3));
    const c = await TestClient.connect(port, traveler.username, traveler.password);
    try {
      await c.waitFor((frame) => frame.type === MsgType.Welcome);
      expect(await c.request(MsgType.InsuranceQuery)).toMatchObject({ type: MsgType.Error, payload: { code: 'NO_PERMISSION', params: { reason: 'standingStationService' } } });
      expect((await c.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await c.waitFor((frame) => frame.type === MsgType.SystemEnter);
      const [row] = await db.query<{ id: number }>(`select id from ship where pilot_character_id=$1`, [charId]);
      const { sys, ship } = game.universe.locate(row.id)!;
      const dock = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === station.id)!;

      await db.tx((q) => faction.changeStanding(q, charId, 'xuanqiong', () => -5));
      expect(await c.request(MsgType.Dock, { station: dock.id })).toMatchObject({ type: MsgType.Error, payload: { code: 'NO_PERMISSION', params: { reason: 'standingDock' } } });
      clock += 1_000;
      await game.tick();
      const patrol = sys.ships().find((candidate) => candidate.npcFaction === 'xuanqiong' && candidate.squadronId != null)!;
      expect(sys.ai.squadrons.get(patrol.squadronId!)?.order).toEqual({ kind: 'attack', targetId: ship.id });
      for (let i = 0; i < 2; i++) dealDamage(sys, ship, ship.id, patrol, { kin: 5, therm: 0, exp: 0, cor: 0 }, new Set());
      await game.tick();
      expect(await faction.factionStandingOf(charId, 'xuanqiong')).toBe(-5.2);
    } finally {
      c.close();
    }
  });

  it('docks a low-security-status pilot at an unflagged outpost and provides fitting and repair', async () => {
    const outposts = Object.values(map.stations).filter((station) => pack.stations[station.stationType].owner === 'unflagged');
    expect(outposts).toHaveLength(3);
    expect(new Set(outposts.map((station) => map.systems[station.systemId].regionId)).size).toBe(3);
    const [station] = outposts;
    expect(map.regions[map.systems[station.systemId].regionId].zone).toBe('nearWild');
    expect(pack.stations[station.stationType].services).toEqual(['fitting', 'repair']);

    const player = await makePlayer(game, '荒域补给员');
    const charId = player.characterId;
    const start = (await pilotedShip(db, charId))!;
    await db.query(`update character set security_status=-1 where id=$1`, [charId]);
    await db.query(`update ship set system_id=$2, station_id=null, space_state='active', pos_x=$3, pos_y=$4, pos_z=$5, armor_hp=1 where id=$1`,
      [start.id, station.systemId, station.pos.x + 500, station.pos.y, station.pos.z]);
    await addBalance(db, 'character', charId, 1_000_000, 'F10');
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      await client.waitFor((frame) => frame.type === MsgType.Welcome);
      const { sys } = game.universe.locate(start.id)!;
      const dock = [...sys.entities.values()].find((entity) => entity.kind === 'celestial' && entity.staticId === station.id)!;
      expect((await client.request(MsgType.Dock, { station: dock.id })).type).toBe(MsgType.Ok);
      await tickUntil(game, () => game.sessions.get(charId)?.dockedStationId === station.id, 12);
      expect((await pilotedShip(db, charId))?.station_id).toBe(station.id);

      const slot = { kind: 'weapon', index: 0 };
      expect((await client.request(MsgType.UnfitModule, { shipId: start.id, slot })).type).toBe(MsgType.Ok);
      const itemId = await game.assets.grant(charId, 'rapid_gun_s', 1, station.id, 'GM');
      expect((await client.request(MsgType.FitModule, { shipId: start.id, itemId, slot })).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.RepairShip, { shipId: start.id })).type).toBe(MsgType.Ok);
      expect((await pilotedShip(db, charId))?.armor_hp).toBeGreaterThan(1);
    } finally {
      client.close();
    }
  });

  it('credits a newly born member of a fallen faction until restoration', async () => {
    const faction = factionOf(game).service;
    await db.query(`update npc_faction_state set fallen_at=$1 where faction_key='nomos'`, [clock - 1_000]);
    const rookie = await makePlayer(game, '复国新成员', 'nomos');
    try {
      const amount = await db.tx((q) => faction.grantContribution(q, rookie.characterId, 100, 'mission'));
      expect(amount).toBe(150);
      expect((await faction.contributionOf(rookie.characterId)).cumulative).toBe(150);
    } finally {
      await db.query(`update npc_faction_state set fallen_at=null where faction_key='nomos'`);
    }
    expect(await db.tx((q) => faction.grantContribution(q, rookie.characterId, 100, 'mission'))).toBe(100);
    expect((await faction.contributionOf(rookie.characterId)).cumulative).toBe(250);
  });
});
