import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { mountedReplicaEquipment } from '@xj/shared/formulas/fusion';
import { reclaimCompensation } from '@xj/shared/formulas/faction';
import { MsgType } from '@xj/shared/protocol/messages';
import type { FusionConfig } from '@xj/shared/nation/fusion';
import { readFusionConfig } from '../../tools/src/config/fusion';
import { openDb, REPO_ROOT, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, pilotedShip, updateShip } from '../src/db/repos/shipRepo';
import { balanceOf } from '../src/db/repos/walletRepo';
import { insertJob } from '../src/industry/blueprintRepo';
import { industryOf } from '../src/industry/index';
import { GameServer } from '../src/game';
import { createPolicy } from '../src/insurance/repo';
import { nationOf } from '../src/nation/index';
import { setItemReplica, setShipReplica } from '../src/nation/replicaRepo';
import { putIntoWarehouse } from '../src/nation/treasuryRepo';
import { warOf } from '../src/war/index';
import { makePlayer, map, TestClient } from './gameHelpers';
import { pack, seededRng } from './helpers';
import { foundNation } from './warHelpers';

const configPack = structuredClone(pack) as typeof pack & { fusion?: FusionConfig };
const config = configPack.fusion ?? readFusionConfig(join(REPO_ROOT, 'config'), configPack)!;
configPack.fusion = config;
let db: Db;
let game: GameServer;
let port: number;
let clock = Date.UTC(2026, 11, 22, 12);

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ port: 0, pack: configPack, map, db, tickMs: 0, rng: seededRng(73), log: () => {}, now: () => clock });
  port = await game.start();
});

afterAll(async () => {
  await game.shutdown();
  await db.close();
});

it('fusion needs two replicas', async () => {
  const nation = await foundNation(game, (elapsed) => { clock += elapsed; });
  const services = nationOf(game);
  const fusion = services.fusion;
  const leader = nation.corp.leader;
  const ship = 'fusion_chenjia';
  const warehouse = { factionId: nation.id, stationId: services.service.warehouseStationOf(services.service.byId(nation.id)!)! };
  const put = (typeKey: string, quantity: number) => db.tx((q) => putIntoWarehouse(q, warehouse,
    { type_key: typeKey, packaged: false, bound: false }, quantity, true, 'GM', null, clock));
  await put('research_data_xuanqiong', 3000);
  await put('research_data_oseria', 3000);
  await put('precision_instrument', 160);
  await put('relic_pristine', 3);
  for (const source of config.designs[ship].components) {
    const project = await services.replica.start(leader, source.hull);
    if ('code' in project) throw new Error(project.code);
    expect(await services.replica.invest(leader, project.id)).toMatchObject({ status: 'done' });
  }
  const list = await fusion.list(leader);
  if ('code' in list) throw new Error(list.code);
  const view = list.projects.find((project) => project.hull === ship)!;
  expect(view).toMatchObject({ shipClass: 'cruiser', researched: false });
  expect(view.originals.map((original) => original.hull)).toEqual(['zhenyue', 'daiweina']);
  const [first, second] = view.originals.map((original) => original.itemId!);
  expect(first).toBeGreaterThan(0);
  expect(second).toBeGreaterThan(0);
  expect(await fusion.research(leader, { hull: ship, originalIds: [first, first] })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'twoReplicaOriginals' } });
  await db.query('insert into blueprint(item_id,is_original,runs_left) values($1,false,1)', [second]);
  expect(await fusion.research(leader, { hull: ship, originalIds: [first, second] })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'twoReplicaOriginals' } });
  await db.query('delete from blueprint where item_id=$1', [second]);
  expect(await fusion.research(leader, { hull: ship, originalIds: [first, second] })).toMatchObject({ code: 'INVALID_INPUT', params: { reason: 'materials', typeKey: 'void_resonator' } });
  expect(await db.query('select id from item where id=any($1::bigint[]) order by id', [[first, second]])).toHaveLength(2);
  await put('void_resonator', 1);
  const outsider = (await makePlayer(game, '融合外人', 'xuanqiong', { skills: 'starter' })).characterId;
  expect(await fusion.research(outsider, { hull: ship, originalIds: [first, second] })).toMatchObject({ code: 'NO_PERMISSION' });
  const client = await TestClient.connect(port, nation.corp.username, nation.corp.password, configPack.version);
  const committed = await client.request(MsgType.PlayerFactionAction, { action: 'fusionResearch', hull: ship, originalIds: [second, first] });
  client.close();
  expect(committed.type).toBe(MsgType.Ok);
  const result = committed.payload as { hull: string; blueprintItemId: number };
  const replay = await fusion.research(leader, { hull: ship, originalIds: [first, second] });
  expect(replay).toMatchObject({ code: 'ALREADY_TAKEN' });
  expect(await db.query('select id from item where id=any($1::bigint[])', [[first, second]])).toEqual([]);
  expect(await db.query('select type_key,owner_type,owner_id,replica_of,bound from item where id=$1', [result.blueprintItemId])).toEqual([
    { type_key: `${ship}_bpo`, owner_type: 'playerFaction', owner_id: nation.id, replica_of: nation.key, bound: true },
  ]);
  expect(await db.query(`select type_key,delta from item_ledger where ref_type='fusion' and ref_id=$1 order by type_key`, [result.blueprintItemId])).toEqual([
    { type_key: 'daiweina_bpo', delta: -1 }, { type_key: 'relic_pristine', delta: -3 },
    { type_key: 'research_data_oseria', delta: -1000 }, { type_key: 'research_data_xuanqiong', delta: -1000 },
    { type_key: 'void_resonator', delta: -1 }, { type_key: 'zhenyue_bpo', delta: -1 },
  ]);
  expect(await services.replica.start(leader, view.originals[0].hull)).toMatchObject({ status: 'open' });
  const archive = await services.replica.list(leader);
  if ('code' in archive) throw new Error(archive.code);
  const weapon = 'replica_mega_gun_m';
  const weaponPlan = archive.blueprints.find((blueprint) => blueprint.product === weapon && blueprint.stock)!;
  const home = nation.corp.station;
  const pilot = (await pilotedShip(db, leader))!;
  await updateShip(db, pilot.id, { station_id: home, system_id: map.stations[home].systemId, space_state: 'docked' });
  const build = async (product: string, id: number) => {
    expect(await services.replica.moveTechnology(leader, id, true)).toBeNull();
    await db.tx(async (q) => {
      // 缩短运输夹具。制造、装备、打包均走正式入口。
      await q.query('update item set location_id=$2 where id=$1', [id, home]);
      for (const [typeKey, quantity] of Object.entries(configPack.recipes[product].inputs)) {
        await createItem(q, { typeKey, quantity, ownerId: leader, locationType: 'hangar', locationId: home }, 'GM', clock);
      }
    });
    const jobs = industryOf(game).jobs;
    const job = await jobs.start(leader, { blueprintItemId: id, runs: 1 });
    if ('code' in job) throw new Error(JSON.stringify(job));
    clock = job.endsAt;
    expect(await jobs.completeDue(clock)).toBeGreaterThanOrEqual(1);
    const [built] = await db.query<{ id: number; bound: boolean; replica_of: string }>(`select id,bound,replica_of from item where type_key=$1 and owner_id=$2 and location_type='hangar'`, [product, leader]);
    expect(built).toMatchObject({ bound: true, replica_of: nation.key });
    return built.id;
  };
  const packed = await build(ship, result.blueprintItemId);
  const module = await build(weapon, weaponPlan.itemId);
  const assembled = await game.assets.assemble(leader, packed);
  if ('code' in assembled) throw new Error(assembled.code);
  const slot = { kind: 'weapon', index: 0 } as const;
  expect(await game.fitting.fit(leader, assembled.shipId, module, slot)).toBeNull();
  expect(await game.fitting.unfit(leader, assembled.shipId, slot)).toBeNull();
  expect(await db.query(`select replica_of,bound from item where type_key=$1 and owner_id=$2 and location_type='hangar'`, [weapon, leader]))
    .toEqual([{ replica_of: nation.key, bound: true }]);
  const repacked = await game.assets.repackage(leader, assembled.shipId);
  if ('code' in repacked) throw new Error(repacked.code);
  expect(await db.query('select replica_of,bound from item where id=$1', [repacked.itemId])).toEqual([{ replica_of: nation.key, bound: true }]);
});

it('replica module 85 percent and selected fusion equipment at 70 percent', () => {
  const normal = configPack.modules.mega_gun_m;
  const replica = configPack.modules.replica_mega_gun_m;
  expect(replica.damage!.kin).toBeCloseTo(normal.damage!.kin * 0.85);
  expect(replica.power).toBe(normal.power);
  expect(replica.cycleTime).toBe(normal.cycleTime);
  expect(configPack.items.replica_mega_gun_m.tradable).toBe(false);
  const reduced = mountedReplicaEquipment(config, 'fusion_chenjia', replica);
  expect(reduced.damage!.kin).toBeCloseTo(normal.damage!.kin * 0.70);
  expect(configPack.ships.fusion_chenjia.params?.regenArmorPctPerS).toBeCloseTo(configPack.ships.daiweina.params!.regenArmorPctPerS * 0.70);
});

it('amnesty reclaims replicas at discount', async () => {
  const nation = await foundNation(game, (elapsed) => { clock += elapsed; });
  const leader = nation.corp.leader;
  const station = nation.corp.station;
  const world = warOf(game);
  const { packed, hull, cargo, module, original, material, job } = await db.tx(async (q) => {
    const home = { ownerId: leader, locationType: 'hangar' as const, locationId: station };
    const packed = await createItem(q, { ...home, typeKey: 'zhenyue', quantity: 1, packaged: true, bound: true }, 'GM', clock);
    await setItemReplica(q, packed.id, nation.key);
    const previous = await pilotedShip(q, leader);
    if (previous) await updateShip(q, previous.id, { pilot_character_id: null });
    const hull = await createFittedShip(q, configPack, { typeKey: 'fusion_chenjia', skin: 'xuanqiong', ownerId: leader, pilotId: leader,
      systemId: map.stations[station].systemId, stationId: station, code: 'GM', at: clock });
    await setShipReplica(q, hull.id, nation.key);
    await createPolicy(q, { ship_id: hull.id, character_id: leader, tier: 'standard', base_price: configPack.items[hull.type_key].basePrice,
      premium: 1000, payout: 3000, starts_at: clock - 1000, expires_at: clock + 1000 });
    const cargo = await createItem(q, { typeKey: 'grey_iron', quantity: 23, ownerId: leader, locationType: 'cargo', locationId: hull.id }, 'GM', clock);
    const module = await createItem(q, { typeKey: 'replica_mega_gun_m', quantity: 1, ownerId: leader, locationType: 'fitted', locationId: hull.id, bound: true }, 'GM', clock);
    await setItemReplica(q, module.id, nation.key);
    await q.query(`insert into ship_fitting(ship_id,slot_type,slot_index,item_id,online) values($1,'weapon',0,$2,true)`, [hull.id, module.id]);
    const original = await createItem(q, { ...home, typeKey: 'fusion_chenjia_bpo', quantity: 1, bound: true }, 'GM', clock);
    await setItemReplica(q, original.id, nation.key);
    const job = await insertJob(q, { character_id: leader, station_id: station, blueprint_item_id: original.id, product: hull.type_key,
      runs: 1, materials: { grey_iron: 11 }, fee: 0, started_at: clock, ends_at: clock + 3_600_000 });
    await q.query(`update item set location_type='industry',location_id=$2 where id=$1`, [original.id, job.id]);
    const material = await createItem(q, { typeKey: 'grey_iron', quantity: 11, ownerId: leader, locationType: 'industry', locationId: job.id }, 'GM', clock);
    return { packed, hull, cargo, module, original, material, job };
  });
  const before = await balanceOf(db, 'character', leader);
  const terms = await world.offerAmnesty('xuanqiong', nation.key, { force: true });
  if (terms == null) throw new Error('招安提议未生成');
  expect(await world.treaty.respondAmnesty(leader, terms, true)).toMatchObject({ status: 'executed' });
  expect(await db.query('select id from item where id=any($1::bigint[])', [[packed.id, module.id, original.id]])).toEqual([]);
  expect(await db.query('select id from ship where id=$1', [hull.id])).toEqual([]);
  expect(await pilotedShip(db, leader)).toMatchObject({ station_id: station });
  expect(await db.query('select status from industry_job where id=$1', [job.id])).toEqual([{ status: 'cancelled' }]);
  expect(await db.query('select location_type,location_id,quantity from item where id=any($1::bigint[]) order by id', [[cargo.id, material.id]])).toEqual([
    { location_type: 'hangar', location_id: station, quantity: 23 }, { location_type: 'hangar', location_id: station, quantity: 11 },
  ]);
  const coins = [packed.type_key, hull.type_key, module.type_key].reduce((sum, key) => sum + reclaimCompensation(configPack.items[key].basePrice, 1), 0);
  expect(await db.query('select outcome from ship_insurance where ship_id=$1', [hull.id])).toEqual([{ outcome: 'recall' }]);
  expect(await balanceOf(db, 'character', leader)).toBe(before + coins + 500);
  expect(await world.diplomacy.sys((q, effects, now) => world.treaty.executeAmnesty(q, effects, terms, now))).toBe(false);
  expect(await balanceOf(db, 'character', leader)).toBe(before + coins + 500);
});
