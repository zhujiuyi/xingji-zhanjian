import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEUTERIUM, JUMP_ARRIVAL_RADIUS_M, JUMP_BEACON_MS, JUMP_TRAVEL_MS, bridgeFuel, jumpCooldown, jumpDriveSpec, jumpFuel, systemDistance } from '@xj/shared/capital/travel';
import type { JumpQueryResult } from '@xj/shared/capital/types';
import { playerStationIdOf, structureEntityIdOf } from '@xj/shared/formulas/structure';
import { strategicRoute } from '@xj/shared/formulas/strategic';
import { add, dist, type Vec3 } from '@xj/shared/math/vec3';
import { encodeFleetOwner, type RoutePreviewResult } from '@xj/shared/military/types';
import { playerFactionKey } from '@xj/shared/nation/types';
import { MsgType } from '@xj/shared/protocol/messages';
import { insertCorp, insertMember } from '../src/corp/corpRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, shipById } from '../src/db/repos/shipRepo';
import { addBalance, balanceOf } from '../src/db/repos/walletRepo';
import { GameServer } from '../src/game';
import { fleetById, insertFleet, insertSquadron, squadronsOf, updateFleet } from '../src/military/fleetRepo';
import { militaryOf } from '../src/military';
import { insertNpcFleet } from '../src/npcArmy/armyRepo';
import { skillsOf } from '../src/skills';
import { strategicOf } from '../src/strategic';
import { structuresOf } from '../src/structure';
import { controlOf } from '../src/territory/control';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';

let db: Db;
let game: GameServer;
let port: number;
let now = Date.UTC(2026, 11, 9, 15);
const clients: TestClient[] = [];
const readyConfig = {
  ...pack,
  fittings: {
    ...pack.fittings,
    fixtureBeacon: { key: 'fixtureBeacon', shipType: 'shuttle_spear', modules: ['jump_beacon'] },
  },
};
const low = Object.values(map.systems).filter(s => s.band === 'low' && s.faction === 'xuanqiong');
const candidates = low.flatMap(source => low.filter(dest => source.id !== dest.id)
  .map(dest => ({ source, dest, ly: systemDistance(map, source.id, dest.id) }))
  .filter(p => p.ly <= 6.5 && strategicRoute(map, p.source.id, p.dest.id) != null));
const { source, dest, ly } = candidates.find(p => strategicRoute(map, p.source.id, p.dest.id)!.length >= 3)!;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: readyConfig, map, db, tickMs: 0, now: () => now, rng: seededRng(12), log: () => {} });
  port = await game.start();
}, 60_000);

afterAll(async () => {
  for (const client of clients) client.close();
  await game?.shutdown();
  await db?.close();
});

async function pilot(name: string, typeKey: string, systemId: number, position: Vec3, fittingKey?: string, stationId: number | null = null, faction: 'xuanqiong' | 'yaoguang' = 'xuanqiong') {
  const p = await makePlayer(game, name, faction, { skills: 'starter' });
  await skillsOf(game).service.gmSetLevels(p.characterId, { jump_navigation: 3 });
  const ship = await db.tx(async q => {
    await q.query('update ship set pilot_character_id = null where pilot_character_id = $1', [p.characterId]);
    const s = await createFittedShip(q, readyConfig, {
      typeKey, fittingKey, skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId, systemId, stationId, at: now, code: 'GM',
    });
    await q.query('update ship set pos_x = $2, pos_y = $3, pos_z = $4 where id = $1', [s.id, position.x, position.y, position.z]);
    return s;
  });
  const client = await TestClient.connect(port, p.username, p.password);
  clients.push(client);
  await client.waitFor(f => f.type === MsgType.SystemEnter);
  return { ...p, client, ship };
}

async function fuelStack(ownerId: number, shipId: number, quantity: number, item = DEUTERIUM) {
  return createItem(db, { typeKey: item, quantity, ownerId, locationType: 'cargo', locationId: shipId }, 'GM', now);
}

async function successful(client: TestClient, type: MsgType, p?: object) {
  const frame = await client.request(type, p);
  expect(frame.type, JSON.stringify(frame.payload)).toBe(MsgType.Ok);
  return frame.payload;
}

async function failure(client: TestClient, type: MsgType, p: object, code: string, reason?: string) {
  const frame = await client.request(type, p);
  expect(frame.type).toBe(MsgType.Error);
  expect(frame.payload).toMatchObject({ code, ...(reason ? { params: { reason } } : {}) });
}

describe('旗舰航行', () => {
  it('jump drive to beacon', async () => {
    const position = game.universe.layoutFor(dest.id).spawn;
    const scout = await pilot('信标先导', 'shuttle_spear', dest.id, position, 'fixtureBeacon');
    const carrier = await pilot('楼船试航', 'louchuan', source.id, game.universe.layoutFor(source.id).spawn, 'fit_louchuan_std', source.stationIds[0]);
    const stack = await fuelStack(carrier.characterId, carrier.ship.id, 40_000);
    await successful(carrier.client, MsgType.ItemMove, { itemId: stack.id, quantity: 40_000, to: { kind: 'fuelHold', shipId: carrier.ship.id } });
    await successful(carrier.client, MsgType.Undock);
    const gate = [...game.universe.systems.get(source.id)!.entities.values()].find(e => e.kind === 'celestial' && e.celestial === 'stargate')!;
    await failure(carrier.client, MsgType.JumpGate, { gate: gate.id }, 'NO_PERMISSION', 'capitalGate');
    const activated = await successful(scout.client, MsgType.ModuleActivate, { slot: 0 });
    expect(activated).toMatchObject({ expiresAt: now + JUMP_BEACON_MS });
    await failure(scout.client, MsgType.MoveDirection, { dir: { x: 1, y: 0, z: 0 } }, 'ON_COOLDOWN', 'beaconDeployed');
    await failure(scout.client, MsgType.RiftTraverse, { portalId: 1 }, 'ON_COOLDOWN', 'beaconDeployed');
    await failure(scout.client, MsgType.RaidOpen, { templateKey: Object.keys(pack.raid.templates)[0] }, 'ON_COOLDOWN', 'beaconDeployed');
    const query = await successful(carrier.client, MsgType.JumpQuery) as JumpQueryResult;
    const beacon = query.beacons.find(b => b.ref.kind === 'ship' && b.ref.id === scout.ship.id)!;
    expect(beacon).toMatchObject({ systemId: dest.id, canJump: true });
    // 单舰跳跃只认己方信标：别的势力、无军团关系的舰长看不到也用不了这个信标
    const stranger = await pilot('异邦舰长', 'shuttle_spear', source.id, game.universe.layoutFor(source.id).spawn, undefined, null, 'yaoguang');
    const theirs = await successful(stranger.client, MsgType.JumpQuery) as JumpQueryResult;
    expect(theirs.beacons.some(b => b.ref.kind === 'ship' && b.ref.id === scout.ship.id)).toBe(false);
    const used = jumpFuel(jumpDriveSpec(pack.ships.louchuan, pack.modules.jump_drive_xl)!, ly, 3);
    await failure(carrier.client,MsgType.JumpDrive,{beacon:beacon.ref},'NO_PERMISSION','rookieTravel');
    const crossed = await successful(carrier.client, MsgType.JumpDrive, { beacon: beacon.ref,confirmed:true });
    expect(crossed).toEqual({ systemId: dest.id, used, cooldownUntil: now + jumpCooldown(ly) });
    expect(carrier.client.frames.filter(f => f.type === MsgType.SystemEnter).at(-1)?.payload).toMatchObject({ systemId: dest.id, shipId: carrier.ship.id });
    const live = game.universe.locate(carrier.ship.id)!;
    expect(dist(live.ship.pos, position)).toBeLessThanOrEqual(JUMP_ARRIVAL_RADIUS_M);
    expect(await shipById(db, carrier.ship.id)).toMatchObject({ system_id: dest.id });
    const [fuel] = await db.query<{ quantity: number }>("select quantity from item where location_id = $1 and location_type = 'fuelHold'", [carrier.ship.id]);
    expect(fuel.quantity).toBe(40_000 - used);
    await failure(carrier.client, MsgType.JumpDrive, { beacon: beacon.ref }, 'ON_COOLDOWN');
  }, 30_000);

  it('jump bridge pair', async () => {
    const structures = structuresOf(game);
    const planets = [source.capitalPlanetId, dest.capitalPlanetId];
    const builder = await pilot('架桥领航', 'tieduo', source.id, structures.slotPos(planets[0], null, 0));
    const corp = await db.tx(async q => {
      const c = await insertCorp(q, { name: '航桥工程团', ticker: 'TRVL', faction: 'xuanqiong', leaderId: builder.characterId, description: '', at: now });
      await insertMember(q, builder.characterId, c.id, [], now);
      for (const id of planets) await q.query(
        `insert into fief (kind, target_id, faction_key, holder_type, holder_id, acquired_at, created_at, updated_at)
         values ('planet', $1, 'xuanqiong', 'corp', $2, $3, $3, $3)
         on conflict (kind, target_id) do update set holder_type = 'corp', holder_id = excluded.holder_id`,
        [id, c.id, now],
      );
      return c;
    });
    const receiver = await pilot('桥端工程师', 'tieduo', dest.id, structures.slotPos(planets[1], null, 0));
    await insertMember(db, receiver.characterId, corp.id, [], now);
    await db.query("update corp set leader_id = $2 where id = $1", [corp.id, receiver.characterId]);
    await structures.reloadRelations();
    const deploy = async (p: typeof builder, planetId: number) => {
      const kit = await fuelStack(p.characterId, p.ship.id, 1, 'kit_jump_bridge');
      const r = await successful(p.client, MsgType.StructureDeploy, { itemId: kit.id, planetId, moonIndex: null, slot: 0 }) as { structure: { id: number } };
      const rods = await fuelStack(p.characterId, p.ship.id, 500, pack.structure.fuelItem);
      await successful(p.client, MsgType.StructureFuel, { structureId: r.structure.id, itemId: rods.id, quantity: 500 });
      await structures.finishTimers(r.structure.id);
      return r.structure.id;
    };
    const right = await deploy(receiver, planets[1]);
    await db.query('update corp set leader_id = $2 where id = $1', [corp.id, builder.characterId]);
    const left = await deploy(builder, planets[0]);
    const secondKit = await fuelStack(builder.characterId, builder.ship.id, 1, 'kit_jump_bridge');
    await failure(builder.client, MsgType.StructureDeploy, { itemId: secondKit.id, planetId: planets[0], moonIndex: null, slot: 1 }, 'ALREADY_TAKEN', 'jumpBridgeSystem');
    await successful(builder.client, MsgType.JumpBridgePair, { from: left, to: right });
    const [pair] = await db.query<{ first_id: number; second_id: number }>('select * from jump_bridge_pair');
    expect([pair.first_id, pair.second_id]).toEqual([right, left]);
    const toll = 720;
    await successful(builder.client, MsgType.JumpStructureSettings, { structureId: left, access: 'corp', toll });
    await fuelStack(builder.characterId, builder.ship.id, 2000);
    await successful(builder.client, MsgType.JumpBridgeFuel, { structureId: left, amount: 2000 });
    await addBalance(db, 'character', builder.characterId, toll, 'F10', undefined, now);
    const before = await balanceOf(db, 'character', builder.characterId);
    const query = await successful(builder.client, MsgType.JumpQuery) as JumpQueryResult;
    expect(query.links.find(l => l.from.id === left)).toMatchObject({ canCross: true, to: { id: right }, from: { toll, fuel: 2000 } });
    const live = game.universe.locate(builder.ship.id)!;
    const bridge = live.sys.get(structureEntityIdOf(left))!;
    live.ship.pos = add(bridge.pos, { x: 1200, y: 0, z: 0 });
    const used = bridgeFuel(pack.ships.tieduo);
    await failure(builder.client,MsgType.JumpBridgeCross,{structureId:left},'NO_PERMISSION','rookieTravel');
    const crossed = await successful(builder.client, MsgType.JumpBridgeCross, { structureId: left,confirmed:true });
    expect(crossed).toEqual({ systemId: dest.id, used, toll });
    expect(await balanceOf(db, 'character', builder.characterId)).toBe(before - toll);
    expect(await balanceOf(db, 'corp', corp.id)).toBe(toll);
    expect((await db.query<{ deuterium: number }>('select deuterium from jump_structure where structure_id = $1', [left]))[0].deuterium).toBe(2000 - used);

    const gateId = dest.gateIds[0];
    const arriving = game.universe.locate(builder.ship.id)!;
    arriving.ship.pos = { ...map.gates[gateId].pos };
    const towerKit = await fuelStack(builder.characterId, builder.ship.id, 1, 'kit_beacon_tower');
    const tower = await successful(builder.client, MsgType.StructureDeploy, {
      itemId: towerKit.id, planetId: dest.capitalPlanetId, gateId, moonIndex: null, slot: 0,
    });
    expect(tower).toMatchObject({ structure: { typeKey: 'beaconTower', gateId } });
  }, 30_000);

  it('fleet with capital splits route', async () => {
    const witness = await pilot('战略先导', 'shuttle_spear', dest.id, game.universe.layoutFor(dest.id).spawn, 'fixtureBeacon');
    await successful(witness.client, MsgType.JumpBeaconDeploy);
    const player = await pilot('舰队司令', 'shuttle_spear', source.id, game.universe.layoutFor(source.id).spawn);
    const fleet = await insertFleet(db, { ownerId: player.characterId, name: '双路行军队', systemId: source.id, stationId: null, at: now, rentPaidUntil: now + 100_000_000 });
    await insertSquadron(db, { fleetId: fleet.id, typeKey: 'louchuan', count: 1, at: now });
    await insertSquadron(db, { fleetId: fleet.id, typeKey: 'dizhu', count: 1, at: now });
    const order = { kind: 'move', systemId: dest.id };
    const preview = await successful(player.client, MsgType.RoutePreview, { fleetId: fleet.id, order }) as RoutePreviewResult;
    const march = preview.march!;
    expect(march.capitals).toMatchObject([{ from: source.id, to: dest.id, kind: 'jump', departAt: now, arriveAt: now + JUMP_TRAVEL_MS }]);
    expect(march.gates.every(leg => leg.kind === 'gate')).toBe(true);
    expect(march.gates.length).toBeGreaterThan(1);
    expect(preview.eta).toBe(march.gates.at(-1)!.arriveAt);
    await successful(player.client, MsgType.StrategicOrderSet, { fleetIds: [fleet.id], order });
    await strategicOf(game).advance();
    now = march.capitals[0].arriveAt;
    await strategicOf(game).advance();
    expect(await fleetById(db, fleet.id)).toMatchObject({ status: 'marching', system_id: source.id, next_system_id: dest.id });
    now = preview.eta;
    expect(await strategicOf(game).advance()).toBeGreaterThan(0);
    expect(await fleetById(db, fleet.id)).toMatchObject({ status: 'garrison', system_id: dest.id, next_system_id: null });
  }, 30_000);

  it('NPC scouts arrive before their capital fleet', async () => {
    const pair = candidates.find(p => p.dest.id !== dest.id && p.dest.id !== source.id)!;
    const ownerId = encodeFleetOwner({ type: 'npcFaction', faction: 'xuanqiong' }).ownerId;
    const fleetId = await insertNpcFleet(db, { ownerId, name: '远程练航舰队', systemId: pair.source.id, stationId: null, at: now });
    await insertSquadron(db, { fleetId, typeKey: 'louchuan', count: 1, at: now });
    await updateFleet(db, fleetId, { orders: [{ kind: 'move', systemId: pair.dest.id }] }, now);
    await strategicOf(game).resume(fleetId);
    const [scout] = await db.query<{ fleet_id: number; system_id: number; deploy_at: number }>('select * from fleet_scout_beacon where march_fleet_id = $1', [fleetId]);
    expect(scout.system_id).toBe(pair.dest.id);
    expect((await fleetById(db, scout.fleet_id))?.status).toBe('marching');
    now = scout.deploy_at;
    await strategicOf(game).advance();
    expect(await fleetById(db, scout.fleet_id)).toMatchObject({ system_id: pair.dest.id, status: 'garrison' });
    const arrival = (await fleetById(db, fleetId))!.next_arrive_at!;
    expect(arrival).toBeGreaterThan(now + JUMP_TRAVEL_MS);
    now = arrival;
    await strategicOf(game).advance();
    expect(await fleetById(db, fleetId)).toMatchObject({ system_id: pair.dest.id, status: 'garrison' });
  }, 30_000);

  it('recruits capital hulls at an online super shipyard', async () => {
    const system = low.find(s => s.id !== source.id && s.id !== dest.id)!;
    const admiral = await pilot('船坞领航员', 'shuttle_spear', system.id, game.universe.layoutFor(system.id).spawn);
    const ctl = controlOf(game);
    const { id, core, update } = await db.tx(async q => {
      const corp = await insertCorp(q, { name: '旗舰招募团', ticker: 'CAPR', faction: 'xuanqiong', leaderId: admiral.characterId, description: '', at: now });
      await insertMember(q, admiral.characterId, corp.id, [], now);
      const [core] = await q.query<{ id: number }>(
        `insert into structure (type_key, owner_corp_id, system_id, planet_id, slot, state, fuel, fuel_settled_at,
          shield_hp, armor_hp, structure_hp, created_at, updated_at)
         values ('factionCore', $1, $2, $3, 0, 'online', 1000, $4, 1, 1, 1, $4, $4) returning id`,
        [corp.id, system.id, system.capitalPlanetId, now],
      );
      const [{ id }] = await q.query<{ id: number }>(
        `insert into player_faction (name, leader_id, main_corp_id, founding_kind, core_structure_id, core_planet_id, founded_at, created_at, updated_at)
         values ('旗舰招募试验国', $1, $2, 'unowned', $3, $4, $5, $5, $5) returning id`,
        [admiral.characterId, corp.id, core.id, system.capitalPlanetId, now],
      );
      const key = playerFactionKey(id);
      await q.query('update character set loyalty = $2 where id = $1', [admiral.characterId, key]);
      await q.query('update corp set faction_key = $2 where id = $1', [corp.id, key]);
      await q.query('update planet_state set dev_pop = 10 where planet_id = $1', [system.capitalPlanetId]);
      const update = await ctl.setPlanetController(q, system.capitalPlanetId, key, 'gm', now);
      await addBalance(q, 'playerFaction', id, 1_000_000_000, 'F10', undefined, now);
      await createItem(q, {
        typeKey: 'louchuan', quantity: 1, ownerId: id, ownerType: 'playerFaction', locationType: 'factionHangar' as never,
        locationId: playerStationIdOf(core.id), packaged: true,
      }, 'GM', now);
      return { id, core: core.id, update };
    });
    ctl.publish(update);
    const req = { stationId: playerStationIdOf(core), count: 1, typeKey: 'louchuan' };
    await failure(admiral.client, MsgType.ShipyardRecruit, req, 'NO_PERMISSION', 'needsSuperShipyard');
    await db.query("update player_faction set super_shipyard_state = 'online' where id = $1", [id]);
    const job = await successful(admiral.client, MsgType.ShipyardRecruit, req) as { endsAt: number };
    now = job.endsAt;
    const yard = militaryOf(game).shipyard;
    expect(await yard.completeDue(now)).toBe(1);
    const [f] = await db.query<{ id: number }>("select id from fleet where owner_type = 'playerFaction' and owner_id = $1", [-id]);
    expect(await squadronsOf(db, [f.id])).toMatchObject([{ type_key: 'louchuan', count: 1 }]);
  }, 30_000);
});
