import { describe, expect, it } from 'vitest';
import { CREW_SERVICE } from '@xj/shared/formulas/crew';
import { trainingWeekStart } from '@xj/shared/formulas/skills';
import type { RaidInstanceView, RaidQueryResult } from '@xj/shared/pve/raidTypes';
import { MsgType, type SystemEnterPayload } from '@xj/shared/protocol/messages';
import type { MapStatsView } from '@xj/shared/world/mapStats';
import { lifengLayout } from '@xj/shared/world/systemLayout';
import { openDb } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { pilotedShip, shipById, updateShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { fleetById, insertFleet, insertSquadron, squadronsOf } from '../src/military/fleetRepo';
import { initialEncounter, raidDifficulty, RaidEncounter } from '../src/raid/encounter';
import { raidOf } from '../src/raid/index';
import { raidById } from '../src/raid/repo';
import { dealDamage, destroyShip } from '../src/space/combat';
import { isShip, isStructure, type ShipEntity, type StructureEntity } from '../src/space/entity';
import { StarSystem } from '../src/space/starSystem';
import { makePlayer, map, TestClient, tickUntil } from './gameHelpers';
import { origin, pack, seededRng } from './helpers';

const DAMAGE = { kin: 1e8, therm: 0, exp: 0, cor: 0 };
const MINUTE = 60_000;
const WEEK = 10080 * MINUTE;

function enemies(sys: StarSystem) {
  return [...sys.entities.values()].filter((entity): entity is ShipEntity | StructureEntity => (isShip(entity) || isStructure(entity)) && !!entity.threat);
}

function kill(sys: StarSystem, pilot: ShipEntity, target: ShipEntity | StructureEntity) {
  const damaged = new Set<number>();
  if (isStructure(target)) sys.threats.damageStructure(sys, pilot, pilot.id, target, DAMAGE, damaged);
  else dealDamage(sys, pilot, pilot.id, target, DAMAGE, damaged);
}

describe('团队空间', () => {
  it('persists party entry, timed phases, fleet and ship losses, and one boss chest per character each maintenance week', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    let now = trainingWeekStart(Date.now()) + 24 * 60 * MINUTE;
    const logs: string[] = [];
    const newGame = () => new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(19), now: () => now, log: (s) => logs.push(s) });
    let game = newGame();
    let captain: TestClient | undefined;
    let wingmate: TestClient | undefined;
    let observer: TestClient | undefined;
    try {
      let port = await game.start();
      const leader = await makePlayer(game, '铸造远征队长', 'xuanqiong', { skills: 'starter' });
      const guest = await makePlayer(game, '铸造远征队员', 'xuanqiong', { skills: 'starter' });
      const stranger = await makePlayer(game, '铸造远征访客', 'xuanqiong', { skills: 'starter' });
      const leadShip = (await pilotedShip(db, leader.characterId))!;
      const guestShip = (await pilotedShip(db, guest.characterId))!;
      const originSystem = leadShip.system_id;
      const request = async <T>(client: TestClient, message: MsgType, payload?: unknown) => {
        const result = await client.request(message, payload);
        const diagnostic = result.type === MsgType.Error ? `${JSON.stringify(result.payload)} ${logs.at(-1) ?? ''}` : MsgType[message];
        expect(result.type, diagnostic).toBe(MsgType.Ok);
        return result.payload as T;
      };
      const connect = async (actor: typeof leader) => {
        const client = await TestClient.connect(port, actor.username, actor.password);
        await client.waitFor((frame) => frame.type === MsgType.SystemEnter);
        return client;
      };
      const instance = async (client: TestClient, id: number): Promise<RaidInstanceView> =>
        (await request<RaidQueryResult>(client, MsgType.RaidQuery)).instances.find((row) => row.id === id)!;
      const open = (actor: TestClient, invitees?: number[]) => request<{ id: number }>(actor, MsgType.RaidOpen, { templateKey: 'silent_foundry', invitees });
      const start = (actor: TestClient, id: number, fleetId?: number) => request<{ systemId: number }>(actor, MsgType.RaidTraverse, { id, fleetId });
      captain = await connect(leader);
      wingmate = await connect(guest);
      observer = await connect(stranger);
      await request(captain, MsgType.Undock);
      await request(wingmate, MsgType.Undock);
      await request(observer, MsgType.Undock);
      expect((await captain.request(MsgType.RaidOpen, { templateKey: 'silent_foundry' })).payload).toMatchObject({ params: { reason: 'raidNeedsKey' } });
      await createItem(db, { typeKey: 'coordinate_key', ownerId: leader.characterId, quantity: 3, locationType: 'cargo', locationId: leadShip.id }, 'GM', now);
      await db.query('insert into contact_block(character_id,target_id,created_at) values($1,$2,$3)', [guest.characterId, leader.characterId, now]);
      expect((await captain.request(MsgType.RaidOpen, { templateKey: 'silent_foundry', invitees: [guest.characterId] })).payload).toMatchObject({ params: { reason: 'raidInviteUnavailable' } });
      await db.query('delete from contact_block where character_id=$1 and target_id=$2', [guest.characterId, leader.characterId]);
      const fleet = await insertFleet(db, { ownerId: leader.characterId, name: '现实损失测试舰队', systemId: originSystem, stationId: null, at: now, rentPaidUntil: now + WEEK });
      await insertSquadron(db, { fleetId: fleet.id, typeKey: 'shuttle_spear', count: 2,
        crewService: [CREW_SERVICE.recruit, CREW_SERVICE.veteran], at: now });
      const first = await open(captain, [guest.characterId]);
      expect(await instance(wingmate, first.id)).toMatchObject({ status: 'forming', invited: true, expiresAt: now + 90 * MINUTE });
      expect((await request<RaidQueryResult>(captain, MsgType.RaidQuery)).fleets).toEqual([{ id: fleet.id, name: fleet.name, ships: 2 }]);
      expect((await request<RaidQueryResult>(observer, MsgType.RaidQuery)).instances).toEqual([]);
      await request(wingmate, MsgType.RaidJoin, { id: first.id });
      expect((await wingmate.request(MsgType.RaidTraverse, { id: first.id })).payload).toMatchObject({ params: { reason: 'raidNeedsLeader' } });
      const { systemId } = await start(captain, first.id, fleet.id);
      expect(systemId).not.toBe(originSystem);
      expect((await captain.waitFor((frame) => frame.type === MsgType.SystemEnter && (frame.payload as SystemEnterPayload).systemId === systemId)).payload).toMatchObject({ raid: true, systemName: '沉寂铸造厂' });
      expect(await fleetById(db, fleet.id)).toMatchObject({ system_id: systemId, status: 'combat' });
      await start(wingmate, first.id);
      expect((await observer.request(MsgType.RaidTraverse, { id: first.id })).payload).toMatchObject({ params: { reason: 'raidNeedsInvite' } });
      const sys = () => game.universe.systems.get(systemId)!;
      const lead = () => sys().ship(leadShip.id)!;
      const rentedShips = () => sys().ships().filter((ship) => !ship.isPlayerShip && ship.owner === leader.characterId);
      expect(await instance(captain, first.id)).toMatchObject({ stage: 1, remaining: 4, difficulty: 1.2, npcShips: 2, inside: true });
      expect(rentedShips().map((ship) => ship.crewService)).toEqual([CREW_SERVICE.recruit, CREW_SERVICE.veteran]);
      expect(rentedShips()[1].modulesFitted.filter((module) => module.grade === 'imp')).toHaveLength(2);
      kill(sys(), lead(), enemies(sys())[0]);
      await game.tick();
      expect(await instance(captain, first.id)).toMatchObject({ stage: 1, remaining: 3, objectiveUntil: now + MINUTE });
      now += MINUTE;
      await game.tick();
      expect(await instance(captain, first.id)).toMatchObject({ stage: 1, remaining: 4 });
      for (const enemy of enemies(sys())) kill(sys(), lead(), enemy);
      await game.tick();
      expect(await raidById(db, first.id)).toMatchObject({ stage: 2 });
      const ally = rentedShips()[0];
      destroyShip(sys(), ally, null);
      for (const [i, enemy] of enemies(sys()).entries()) kill(sys(), i === 0 ? sys().ship(guestShip.id)! : lead(), enemy);
      await game.tick();
      expect(await instance(captain, first.id)).toMatchObject({ stage: 2, wave: 2 });
      await game.shutdown();
      captain = wingmate = observer = undefined;
      game = newGame();
      port = await game.start();
      captain = await connect(leader);
      wingmate = await connect(guest);
      observer = await connect(stranger);
      expect(await instance(captain, first.id)).toMatchObject({ stage: 2, wave: 2, inside: true });
      expect(rentedShips().map((ship) => ship.crewService)).toEqual([CREW_SERVICE.veteran]);
      const losses = () => request<MapStatsView>(observer!, MsgType.MapStatsQuery);
      expect((await losses()).online.map(([id]) => id)).not.toContain(systemId);
      destroyShip(sys(), sys().ship(guestShip.id)!, null);
      for (const enemy of enemies(sys())) kill(sys(), lead(), enemy);
      await game.tick();
      expect(await shipById(db, guestShip.id)).toBeNull();
      const capsule = await pilotedShip(db, guest.characterId);
      expect(capsule).toMatchObject({ system_id: systemId, type_key: pack.clones.capsule.typeKey, station_id: null });
      expect((await losses()).kills.map(([id]) => id)).not.toContain(systemId);
      const foundryBoss = sys().ships().find((ship) => ship.npcKey === 'npc_keeper_foundry_overseer')!;
      foundryBoss.hp = { shield: 0, armor: foundryBoss.hpMax.armor / 4, structure: foundryBoss.hpMax.structure };
      await game.tick();
      expect(enemies(sys()).filter((enemy) => enemy.name.startsWith('修复节点'))).toHaveLength(4);
      for (const enemy of enemies(sys()).filter(isStructure)) kill(sys(), lead(), enemy);
      await game.tick();
      kill(sys(), lead(), foundryBoss);
      await game.tick();
      expect(await instance(captain, first.id)).toMatchObject({ stage: 3, status: 'cleared', reward: { claimed: false, drops: expect.any(Array) } });
      expect(await instance(wingmate, first.id)).toMatchObject({ status: 'cleared', reward: { claimed: false } });
      expect(await fleetById(db, fleet.id)).toMatchObject({ system_id: originSystem, status: 'garrison' });
      expect(await squadronsOf(db, [fleet.id])).toEqual([expect.objectContaining({ count: 1, crew_service: [CREW_SERVICE.veteran] })]);
      const credits = () => db.query<{ character_id: number; delta: number }>("select character_id,delta from training_ledger where source='raid' order by character_id,id");
      expect(await credits()).toEqual([{ character_id: leader.characterId, delta: 8000 }, { character_id: guest.characterId, delta: 8000 }]);
      const initialBalance = await db.query<{ sum: number }>("select coalesce(sum(amount),0)::bigint as sum from wallet_ledger where code='F01' and ref_type='raid' and ref_id=$1", [first.id]);
      expect(initialBalance[0].sum).toBeGreaterThan(0);
      expect(await start(wingmate, first.id)).toMatchObject({ systemId: originSystem });
      const safe = game.universe.locate(capsule!.id)!;
      const station = [...safe.sys.entities.values()].find((e) => e.kind === 'celestial' && e.celestial === 'station' && e.staticId === guestShip.station_id)!;
      safe.ship.pos = { x: station.pos.x, y: station.pos.y, z: station.pos.z + station.radius + 500 };
      await request(wingmate, MsgType.Dock, { station: station.id });
      await tickUntil(game, () => game.sessions.get(guest.characterId)?.dockedStationId === guestShip.station_id);
      await request(wingmate, MsgType.RaidClaim, { id: first.id });
      const items = () => db.query("select id,type_key from item where owner_id=$1 and id in (select item_id from item_ledger where code='RAID_LOOT') order by id", [guest.characterId]);
      const claimed = await items();
      expect(claimed.length).toBeGreaterThan(0);
      await request(wingmate, MsgType.RaidClaim, { id: first.id });
      expect(await items()).toEqual(claimed);
      await start(captain, first.id);
      const repeat = await open(captain);
      const repeatSystem = (await start(captain, repeat.id)).systemId;
      const duplicate = game.universe.systems.get(repeatSystem)!;
      for (let phase = 0; phase < 8 && (await raidById(db, repeat.id))?.status === 'active'; phase++) {
        for (const enemy of enemies(duplicate)) kill(duplicate, duplicate.ship(leadShip.id)!, enemy);
        await game.tick();
      }
      expect(await instance(captain, repeat.id)).toMatchObject({ stage: 3, status: 'cleared' });
      expect((await instance(captain, repeat.id)).reward).toBeUndefined();
      expect(await credits()).toHaveLength(2);
      const repeatBounty = await db.query<{ sum: number }>("select coalesce(sum(amount),0)::bigint as sum from wallet_ledger where code='F01' and ref_type='raid' and ref_id=$1", [repeat.id]);
      expect(repeatBounty[0].sum).toBeGreaterThan(0);
      now += WEEK;
      await raidOf(game).maintain();
      expect(game.universe.raidLayouts.has(repeatSystem)).toBe(false);
      expect(await shipById(db, leadShip.id)).toMatchObject({ system_id: originSystem });
      expect((await request<RaidQueryResult>(captain, MsgType.RaidQuery)).templates?.find((t) => t.key === 'silent_foundry')?.lockoutUntil).toBeNull();
      expect(logs.filter((log) => log.includes('结算等待重试') || log.includes('模拟步出错'))).toEqual([]);
    } finally {
      for (const client of [captain, wingmate, observer]) client?.close();
      await game.shutdown();
      await db.close();
    }
  }, 45_000);

  it('uses exact party scaling and applies spore fog, hatch pressure, mines, and warp escape', () => {
    expect([raidDifficulty(1, 0), raidDifficulty(1, 6), raidDifficulty(5, 0)]).toEqual([0.8, 1.4, 1.6]);
    let now = 60_000;
    const setup = (key: string, stage: number) => {
      const sys = new StarSystem(lifengLayout(), pack, seededRng());
      const pilot = sys.spawnShip({ fitting: 'fit_spear_std', owner: 7, side: 'player', isPlayerShip: true, pos: origin() });
      const encounter = new RaidEncounter(sys, pack.raid.templates[key], stage, initialEncounter(0.8), () => now, Infinity);
      return { sys, pilot, encounter };
    };
    const spores = setup('corrupt_hive_abyss', 1);
    const baseRange = spores.pilot.fitted.attrs.lockRange;
    spores.encounter.applyEnvironment();
    expect(spores.pilot.fitted.attrs.lockRange).toBeCloseTo(baseRange * 0.6);
    for (let wave = 0; wave < 2; wave++) {
      for (const enemy of enemies(spores.sys)) kill(spores.sys, spores.pilot, enemy);
      spores.sys.step(1);
    }
    expect(spores.encounter.stage).toBe(2);
    expect(spores.pilot.fitted.attrs.lockRange).toBeCloseTo(baseRange);
    expect(enemies(spores.sys).filter((enemy) => enemy.name.startsWith('卵囊'))).toHaveLength(3);
    for (const enemy of enemies(spores.sys)) kill(spores.sys, spores.pilot, enemy);
    spores.sys.step(1);
    const mother = spores.sys.ships().find((ship) => ship.npcKey === 'npc_swarm_mother')!;
    expect(mother.threat?.npc.tactics?.corrosion).toMatchObject({ damagePerS: 60 });
    now += MINUTE;
    spores.sys.step(1);
    expect(enemies(spores.sys).filter((enemy) => enemy.name.startsWith('巢母子舰'))).toHaveLength(8);

    const minefield = setup('black_anchor_berth', 1);
    minefield.pilot.pos = { ...enemies(minefield.sys)[0].pos };
    const mineStep = minefield.sys.step(1);
    expect(mineStep.combat.some((event) => event.kind === 'explode')).toBe(true);
    expect(minefield.encounter.remaining).toBe(3);
    expect(minefield.pilot.hp.shield).toBeLessThan(minefield.pilot.hpMax.shield);

    const head = setup('black_anchor_berth', 3);
    const boss = head.sys.ships().find((ship) => ship.npcKey === 'npc_anchor_head')!;
    boss.hp = { shield: 0, armor: 0, structure: 10 };
    head.sys.step(1);
    expect(head.encounter.objectiveUntil).toBe(now + 12_000);
    now += 12_000;
    head.sys.step(1);
    expect(head.encounter.outcome).toBe('escaped');
    expect(head.sys.ship(boss.id)).toBeUndefined();

    const tackled = setup('black_anchor_berth', 3);
    const heldBoss = tackled.sys.ships().find((ship) => ship.npcKey === 'npc_anchor_head')!;
    heldBoss.hp = { shield: 0, armor: 0, structure: 10 };
    tackled.sys.step(1);
    heldBoss.scrambled = { until: tackled.sys.time + 4, points: 1 };
    tackled.sys.step(1);
    expect(tackled.encounter.objectiveUntil).toBeUndefined();
    now += MINUTE;
    tackled.sys.step(1);
    kill(tackled.sys, tackled.pilot, heldBoss);
    tackled.sys.step(1);
    expect(tackled.encounter.outcome).toBe('cleared');
  });
});
