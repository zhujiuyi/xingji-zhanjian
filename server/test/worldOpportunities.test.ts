import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import { openDb, type Db } from '../src/db/db';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { maintainSignalRegion } from '../src/exploration/regionalSignals';
import { explorationOf } from '../src/exploration/index';
import { GameServer } from '../src/game';
import { insertEvent } from '../src/npcEconomy/depotRepo';
import { worldEventOf } from '../src/worldEvent/index';
import { creditOpportunity } from '../src/worldEvent/opportunities';
import { strategyAiOf } from '../src/strategyAi/index';
import { spendNpcReserve } from '../src/strategyAi/reserve';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

const HOUR = 3_600_000;
let now = Date.UTC(2026, 11, 17, 12);
let db: Db;
let game: GameServer;
let port: number;
let forceAmbush = false;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  const random = seededRng(29);
  game = new GameServer({ db, pack, map, port: 0, tickMs: 0, now: () => now, rng: () => forceAmbush ? 0 : random(), log: () => {} });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

describe('世界机遇与 NPC 经济事件', () => {
  it('announces and opens the two temporary sites, then settles the exploration reward once', async () => {
    const player = await makePlayer(game, '回响勘测员');
    const opportunity = worldEventOf(game).opportunities;
    now += 30 * 24 * HOUR;
    await opportunity.tick(now);
    const waiting = (await opportunity.query(now, player.characterId)).events.filter((event) => event.kind === 'weaverEcho' || event.kind === 'meteorShower');
    expect(waiting.map((event) => event.stage)).toEqual(['omen', 'omen']);
    expect(waiting.every((event) => event.stageEndsAt > now)).toBe(true);
    now = Math.max(...waiting.map((event) => event.stageEndsAt));
    await opportunity.tick(now);
    const active = await db.query<{ id: number; signal_id: number; kind: string; system_id: number; ends_at: number }>(`select * from world_opportunity order by id`);
    const echo = active.find((event) => event.kind === 'weaverEcho')!;
    const meteor = active.find((event) => event.kind === 'meteorShower')!;
    expect(map.regions[map.systems[echo.system_id].regionId].zone).toBe('deepWild');
    expect(await db.query(`select code,site_key from signal where id=$1`, [echo.signal_id])).toEqual([{ code: `WVR-${echo.id}`, site_key: 'relic_t4' }]);
    expect(await db.query(`select code,site_key from signal where id=$1`, [meteor.signal_id])).toEqual([{ code: `MTR-${meteor.id}`, site_key: 'resource_t3' }]);
    await db.tx((q) => creditOpportunity(q, echo.signal_id, player.characterId, 35_000, now));
    now = echo.ends_at;
    await opportunity.tick(now);
    await opportunity.tick(now);
    expect(await db.query(`select delta from training_ledger where character_id=$1 and source='worldEvent' and ref_type='worldOpportunity'`, [player.characterId]))
      .toEqual([{ delta: 8_000 }]);
    expect((await opportunity.query(now, player.characterId)).prizes).toContainEqual({ eventId: -echo.id, kind: 'weaverEcho', rank: 3, title: '织网回响首功' });
  });

  it('adds each economic signal batch once and leaves the core signal pool in place', async () => {
    const region = Object.values(map.regions).find((area) => area.zone === 'deepWild')!;
    const events = await db.tx((q) => insertEvent(q, { kind: 'relicSurge', regionId: region.id, startsAt: now, endsAt: now + 7 * 24 * HOUR }));
    const fill = () => db.tx(async (q) => {
      await q.query(`update signal_region_pool set next_due_at=0 where region_id=$1`, [region.id]);
      await maintainSignalRegion(game, q, region.id, now, () => pack.signals.perSystem.deepWild, () => ({ x: 1e11, y: 1e11, z: 1e11 }));
    });
    await fill();
    await fill();
    const signals = await db.query<{ kind: string; site_key: string }>(`select kind,site_key from signal where code like $1`, [`ECO-${events}-%`]);
    expect(signals).toHaveLength(region.systemIds.length * 2);
    expect(signals.every((signal) => signal.kind === 'relic' && signal.site_key === 'relic_t4')).toBe(true);
  });

  it('shares a resolved public signal with current fleet members without paying scanning training again', async () => {
    const source = await makePlayer(game, '信号发现者');
    const peer = await makePlayer(game, '编队勘测员');
    const systemId = Object.values(map.systems).find((system) => !system.isNewbie)!.id;
    const service = explorationOf(game);
    const signal = await db.tx(async (q) => {
      const rows = await service.ensureSignals(q, systemId, now);
      const first = rows.find((row) => row.owner_character_id == null)!;
      await q.query(`insert into signal_scan_reward(character_id,signal_id,created_at) values ($1,$2,$3)`, [source.characterId, first.id, now]);
      const [group] = await q.query<{ id: number }>(`insert into player_fleet_group(leader_id,created_at) values ($1,$2) returning id`, [source.characterId, now]);
      await q.query(`insert into player_fleet_member(character_id,group_id,joined_at) values ($1,$3,$4),($2,$3,$4)`,
        [source.characterId, peer.characterId, group.id, now]);
      return first;
    });
    expect(await service.shareSignal(source.characterId, signal.id, 'group')).toEqual({ shared: 1 });
    expect(await service.shareSignal(source.characterId, signal.id, 'group')).toEqual({ shared: 0 });
    expect(await db.query(`select character_id,shared_by from signal_share where signal_id=$1`, [signal.id]))
      .toEqual([{ character_id: peer.characterId, shared_by: source.characterId }]);
    expect(await db.query(`select 1 from training_ledger where character_id=$1 and source='scan'`, [peer.characterId])).toHaveLength(0);
  });

  it('announces the first actual scan of a public signal kind and lists it in the system notes', async () => {
    const source = await makePlayer(game, '公开首探员');
    const client = await TestClient.connect(port, source.username, source.password);
    try {
      await client.waitFor((f) => f.type === MsgType.Welcome);
      expect((await client.request(MsgType.Undock)).type).toBe(MsgType.Ok);
      await client.waitFor((f) => f.type === MsgType.SystemEnter);
      const row = (await pilotedShip(db, source.characterId))!;
      const place = game.universe.locate(row.id)!;
      place.ship.modulesFitted.unshift(pack.modules.probe_launcher_adv);
      const service = explorationOf(game);
      const [target] = await db.tx((q) => service.ensureSignals(q, row.system_id, now));
      const center = { x: target.pos_x, y: target.pos_y, z: target.pos_z };
      expect((await client.request(MsgType.ProbeLaunch, { center, radiusAu: 0.5, count: 8, formation: 'compact' })).type).toBe(MsgType.Ok);
      expect((await client.request(MsgType.ScanProbes, { band: target.band })).type).toBe(MsgType.Ok);
      const response = await client.request(MsgType.SystemDiscoveriesQuery, { systemId: row.system_id });
      expect(response.type).toBe(MsgType.Ok);
      expect(response.payload).toMatchObject({ discoveries: expect.arrayContaining([expect.objectContaining({ characterName: '公开首探员' })]) });
      await client.waitFor((f) => f.type === MsgType.Notify && String((f.payload as { text?: string }).text).includes('首个发现者'));
    } finally {
      client.close();
    }
  });

  it('spawns a private pirate interception at the exit after a real low-security gate movement', async () => {
    const pilot = await makePlayer(game, '货运遇袭员');
    const gate = Object.values(map.gates).find((entry) => map.systems[entry.systemId].band === 'high' && map.systems[entry.destSystemId].band === 'low')!;
    const ship = (await pilotedShip(db, pilot.characterId))!;
    await updateShip(db, ship.id, { system_id: gate.systemId, station_id: null, space_state: 'active' });
    game.universe.placeShip((await shipById(db, ship.id))!, [], gate.pos);
    forceAmbush = true;
    try {
      await game.handleTransit(gate.systemId, { kind: 'jump', shipId: ship.id, gateStaticId: gate.id, destSystemId: gate.destSystemId, destGateId: gate.destGateId });
    } finally {
      forceAmbush = false;
    }
    const sys = game.universe.systems.get(gate.destSystemId)!;
    expect(sys.ships().filter((s) => s.privateTo === pilot.characterId && s.threat?.npc.group === 'unflagged')).toHaveLength(2);
  });

  it('dispatches an NPC military fleet to clear a threatening unowned border', async () => {
    const edge = Object.values(map.gates).find((gate) => map.systems[gate.systemId].faction != null
      && ['nearWild', 'deepWild'].includes(map.regions[map.systems[gate.destSystemId].regionId].zone))!;
    const faction = map.systems[edge.systemId].faction!;
    const region = map.systems[edge.destSystemId].regionId;
    await db.query(`update world_pirate_region set threat=100 where region_id=$1`, [region]);
    const ai = strategyAiOf(game).service;
    expect((await ai.runRound(faction, now)).some((candidate) => candidate.action === 'clearThreat')).toBe(true);
    expect(await db.query(`select data->'fleets' as fleets from ai_log where kind='clearThreat' and faction_key=$1`, [faction]))
      .toEqual([{ fleets: [expect.any(Number)] }]);
  });

  it('debits national reserve and its current strategic power using the depot value scale', async () => {
    const value = 3 * pack.npcEconomy.powerDivisor;
    await db.query(`update npc_faction_state set war_reserve=12,power=400 where faction_key='nomos'`);
    await db.tx((q) => spendNpcReserve(game, q, 'nomos', value, now));
    expect(await db.query(`select war_reserve,power from npc_faction_state where faction_key='nomos'`)).toEqual([{ war_reserve: 9, power: 397 }]);
  });
});
