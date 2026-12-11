import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MsgType } from '@xj/shared/protocol/messages';
import type { WorldEventQueryResult } from '@xj/shared/pve/types';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { openDb, type Db } from '../src/db/db';
import { balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { insertSquadron, squadronsOf, updateFleet } from '../src/military/fleetRepo';
import { insertNpcFleet } from '../src/npcArmy/armyRepo';
import { siegeOf } from '../src/siege/index';
import { isShip, isStructure } from '../src/space/entity';
import type { StarSystem } from '../src/space/starSystem';
import { controlOf } from '../src/territory/control';
import { worldEventOf } from '../src/worldEvent/index';
import { DAY, SEC, type EventRow, type FrontRow } from '../src/worldEvent/repo';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

let now = Date.UTC(2026, 11, 20, 12);
let game: GameServer;
let db: Db;
let port: number;
const logs: string[] = [];
const damage = { kin: 1e9, therm: 1e9, exp: 0, cor: 0 };
const fiefs = Object.values(map.systems).filter((system) => !system.isNewbie && system.faction === 'xuanqiong'
  && map.regions[system.regionId].zone === 'fief' && system.planetIds.length > 1);
const deep = Object.values(map.systems).find((system) => map.regions[system.regionId].zone === 'deepWild')!;
const events = () => worldEventOf(game).invasions;
const control = () => controlOf(game);
const front = async (eventId: number) => (await db.query<FrontRow>('select * from world_event_front where event_id=$1', [eventId]))[0];
const status = async (eventId: number) => (await db.query<EventRow>('select * from world_event where id=$1', [eventId]))[0];

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(53), log: (line) => logs.push(line), now: () => now });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
  expect(logs.filter((line) => /开服任务 worldEvents 出错|入侵单位 .* 的击毁等待重试/.test(line))).toEqual([]);
});

function shipsOfEvent(sys: StarSystem, eventId: number) {
  return [...sys.entities.values()].filter((entity) => (isShip(entity) || isStructure(entity)) && entity.threat?.worldEvent?.eventId === eventId);
}

describe('入侵事件', () => {
  it('world event lifecycle escorts a convoy and settles an invasion once', async () => {
    const system = fiefs[0];
    const player = await makePlayer(game, '劫掠护航员', 'xuanqiong', { skills: 'starter' });
    const client = await TestClient.connect(port, player.username, player.password);
    try {
      const starts = now + pack.worldEvent.omenS.min * SEC;
      const eventId = (await events().schedule('raid', [system.id], starts))!;
      const omen = (await client.request(MsgType.WorldEventQuery)).payload as WorldEventQueryResult;
      expect(omen.events.find((event) => event.id === eventId)).toMatchObject({ stage: 'omen', targets: [] });
      now = starts;
      const sys = game.universe.activate(system.id);
      const pilot = sys.spawnShip({ shipType: 'tieduo', modules: [], owner: player.characterId, side: 'player', isPlayerShip: true, pos: sys.layout.spawn });
      await events().tick(now);
      await events().afterStep(sys, sys.step(0), now);
      expect((await status(eventId)).stage).toBe('outbreak');
      const convoy = sys.ships().find((ship) => ship.name === '商会补给队')!;
      expect(convoy.cmd.kind).toBe('moveTo');
      if (convoy.cmd.kind !== 'moveTo') throw new Error('商队缺少航线');
      convoy.pos = { ...convoy.cmd.pos };
      pilot.pos = { ...convoy.pos };
      await events().afterStep(sys, sys.step(0), now);
      const base = shipsOfEvent(sys, eventId).find((entity) => entity.name === '劫掠队前进基地');
      if (!isStructure(base)) throw new Error('劫掠基地未生成');
      sys.threats.damageStructure(sys, pilot, pilot.id, base, damage, new Set());
      const step = sys.step(0);
      expect(step.kills.map((kill) => kill.shipId)).toContain(base.id);
      await Promise.all([events().afterStep(sys, step, now), events().afterStep(sys, step, now)]);
      const receipts = await db.query('select entity_id from world_event_kill where event_id=$1', [eventId]);
      expect(receipts).toEqual([{ entity_id: base.id }]);
      const [participant] = await db.query<{ points: number; domestic: boolean }>('select points,domestic from world_event_participant where event_id=$1 and character_id=$2', [eventId, player.characterId]);
      const killed = step.kills.find((kill) => kill.shipId === base.id)!;
      expect(participant).toEqual({ points: pack.worldEvent.scoring.objective * 2 + killed.attackers[0].damage, domestic: true });
      const balance = await balanceOf(db, 'character', player.characterId);
      await events().tick(now);
      await events().tick(now);
      expect((await status(eventId)).stage).toBe('won');
      expect(await balanceOf(db, 'character', player.characterId)).toBe(balance + pack.worldEvent.prizes[2].coins);
      expect(await db.query(`select delta from training_ledger where source='worldEvent' and ref_id=$1`, [eventId])).toEqual([{ delta: 8000 }]);
      expect(await db.query(`select delta_available from contribution_ledger where source='defense' and ref_id=$1`, [eventId])).toEqual([{ delta_available: 3000 }]);
      const prize = (await client.request(MsgType.WorldEventQuery)).payload as WorldEventQueryResult;
      expect(prize.prizes).toContainEqual({ eventId, kind: 'raid', rank: 3, title: '大劫掠·首功' });
      await events().afterStep(sys, sys.step(0), now);
      expect(shipsOfEvent(sys, eventId)).toEqual([]);
      sys.removeEntity(pilot.id);
    } finally {
      client.ws.close();
    }
  });

  it('awakening spawns waves every 10 min per surviving beacon', async () => {
    now += 1_000;
    const eventId = (await events().schedule('awakening', [deep.id], now))!;
    const sys = game.universe.activate(deep.id);
    await events().tick(now);
    await events().afterStep(sys, sys.step(0), now);
    const guards = () => shipsOfEvent(sys, eventId).filter((entity) => isShip(entity) && entity.threat?.worldEvent?.targetId == null);
    const beacons = shipsOfEvent(sys, eventId).filter((entity) => isStructure(entity) && entity.typeKey === 'npc_keeper_awakening_beacon');
    expect(beacons).toHaveLength(3);
    expect(shipsOfEvent(sys, eventId).filter((entity) => isShip(entity) && entity.npcKey === 'npc_keeper_awakened_colossus')).toHaveLength(1);
    const summon = pack.npcs.npc_keeper_awakening_beacon.tactics!.summon!;
    const waveSize = summon.wave.reduce((count, unit) => count + unit.count, 0);
    expect(summon.intervalS).toBe(600);
    sys.step(599);
    expect(guards()).toHaveLength(0);
    sys.step(1);
    expect(guards()).toHaveLength(3 * waveSize);
    const first = beacons[0];
    if (!isStructure(first)) throw new Error('苏醒信标未生成');
    sys.threats.damageStructure(sys, null, 0, first, damage, new Set());
    const replay = sys.step(0);
    await events().afterStep(sys, replay, now);
    await events().afterStep(sys, replay, now);
    expect(await db.query(`select count,defeated from world_event_target where event_id=$1 and role='source'`, [eventId])).toEqual([{ count: 3, defeated: 1 }]);
    sys.step(599);
    expect(guards()).toHaveLength(3 * waveSize);
    sys.step(1);
    expect(guards()).toHaveLength(5 * waveSize);
    for (const beacon of beacons.slice(1)) {
      if (isStructure(beacon)) sys.threats.damageStructure(sys, null, 0, beacon, damage, new Set());
    }
    await events().afterStep(sys, sys.step(0), now);
    await events().tick(now);
    await events().afterStep(sys, sys.step(0), now);
    expect((await status(eventId)).stage).toBe('won');
    expect(shipsOfEvent(sys, eventId)).toEqual([]);
  });

  it('offline invasion resistance uses a stationed reinforcement fleet and writes back its battle losses', async () => {
    const system = fiefs[2];
    const ownerId = encodeFleetOwner({ type: 'npcFaction', faction: 'xuanqiong' }).ownerId;
    const fleetId = await insertNpcFleet(db, { ownerId, systemId: system.id, stationId: null, name: '入侵增援舰队', at: now });
    await updateFleet(db, fleetId, { orders: [{ kind: 'garrison', systemId: system.id }] }, now);
    await insertSquadron(db, { fleetId, typeKey: 'shuttle_spear', count: 1, at: now });
    await db.query('update planet_garrison set strength=0,power=0 where planet_id=$1', [system.capitalPlanetId]);
    const eventId = (await events().schedule('swarm', [system.id], now))!;
    expect(eventId).not.toBeNull();
    await events().tick(now);
    expect(await squadronsOf(db, [fleetId])).toEqual([]);
    expect((await front(eventId)).due_at).toBe(now);
    await events().tick(now);
    expect((await front(eventId)).stage).toBe('invaded');
  });

  it('suppresses orbital defenses before the full contest and restores a lost fief once', async () => {
    const system = fiefs[1];
    const planetId = system.planetIds.find((id) => id !== system.capitalPlanetId)!;
    const controller = control().planetController(planetId)!;
    for (const id of system.planetIds) {
      if (id === planetId || id === system.capitalPlanetId) continue;
      control().publish(await db.tx((q) => control().setPlanetController(q, id, null, 'gm', now)));
    }
    await db.query(`update planet_state set dev_def=4,dev_res=4 where planet_id=$1`, [planetId]);
    await db.query(`update fief set holder_type='corp',holder_id=9999 where kind='planet' and target_id=$1`, [planetId]);
    await siegeOf(game).refreshLevel(planetId);
    const sys = game.universe.activate(system.id);
    const pilot = sys.spawnShip({ shipType: 'tieduo', modules: [], owner: 1, side: 'player', isPlayerShip: true, pos: sys.layout.spawn });
    const eventId = (await events().schedule('swarm', [system.id], now))!;
    await events().tick(now);
    const stages = pack.worldEvent.stagesS;
    now += stages.outbreak * SEC;
    await events().tick(now);
    expect(await front(eventId)).toMatchObject({ stage: 'invaded', invaded_at: now });
    now += stages.invaded * SEC;
    await events().tick(now);
    expect(await front(eventId)).toMatchObject({ stage: 'siege', siege_phase: 'suppression', occupation_planet_id: planetId });
    await events().afterStep(sys, sys.step(0), now);
    const generator = sys.siege.generator(sys, planetId)!;
    const assault = shipsOfEvent(sys, eventId).filter((entity) => isShip(entity) && entity.threat?.worldEvent?.siegePlanetId === planetId);
    for (const ship of assault) ship.pos = { ...generator.pos, x: generator.pos.x + 3_500 };
    const shield = generator.hp.shield;
    for (let second = 0; second < 15 && generator.hp.shield === shield; second++) {
      await events().afterStep(sys, sys.step(1), now);
    }
    expect(generator.hp.shield).toBeLessThan(shield);
    now += (stages.siege + 1) * SEC;
    await events().tick(now);
    expect(control().planetController(planetId)).toBe(controller);
    const orbit = sys.siege.of(sys, planetId);
    expect(orbit.length).toBeGreaterThan(0);
    for (const defense of orbit) sys.structures.damage(sys, null, 0, defense, damage, new Set());
    await events().tick(now);
    const contest = await front(eventId);
    expect(contest).toMatchObject({ stage: 'siege', siege_phase: 'contest', due_at: now + stages.siege * SEC });
    now = contest.due_at - 1;
    await events().tick(now);
    expect(control().planetController(planetId)).toBe(controller);
    now = contest.due_at;
    await events().tick(now);
    expect(await front(eventId)).toMatchObject({ stage: 'lost', occupation_planet_id: null });
    expect(control().planetController(planetId)).toBe(null);
    expect(await db.query('select dev_def,dev_res from planet_state where planet_id=$1', [planetId])).toEqual([{ dev_def: 2, dev_res: 2 }]);
    expect(events().natives.swarmLevel(system.id)).toBe(4);
    expect((await siegeOf(game).hooks.nativeGuardWaves?.(planetId))?.flat().every((unit) => pack.npcs[unit.npc].group === 'swarm')).toBe(true);
    const [loss] = await db.query('select original_holder_id,restore_until from world_event_lost_planet where event_id=$1', [eventId]);
    expect(loss).toEqual({ original_holder_id: 9999, restore_until: now + 7 * DAY });
    now += stages.spreading * SEC;
    await events().tick(now);
    expect(await front(eventId)).toMatchObject({ stage: 'siege', occupation_planet_id: system.capitalPlanetId });
    control().publish(await db.tx((q) => control().setPlanetController(q, planetId, controller, 'expansion', now)));
    await events().restorePlanet(planetId, controller, now);
    await events().restorePlanet(planetId, controller, now + 1);
    expect(await db.query(`select holder_type,holder_id,acquired_at from fief where kind='planet' and target_id=$1`, [planetId])).toEqual([{ holder_type: 'corp', holder_id: 9999, acquired_at: now }]);
    sys.removeEntity(pilot.id);
  });
});
