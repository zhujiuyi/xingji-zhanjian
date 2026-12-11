import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSquad, resolveRound, type BForce, type BState } from '@xj/shared/formulas/battle';
import { MsgType } from '@xj/shared/protocol/messages';
import type { WreckView } from '@xj/shared/wreck/types';
import { battlesOf } from '../src/battle/index';
import { insertBattle, type BattleSaved } from '../src/battle/battleRepo';
import { openDb, type Db } from '../src/db/db';
import { createItem } from '../src/db/repos/itemRepo';
import { createFittedShip, pilotedShip, updateShip } from '../src/db/repos/shipRepo';
import { GameServer } from '../src/game';
import { destroyShip } from '../src/space/combat';
import type { WreckEntity } from '../src/space/entity';
import { wreckOf } from '../src/wreck/index';
import { wreckItems, type WreckRow } from '../src/wreck/repo';
import { makePlayer, map, TestClient, tickN, tickUntil } from './gameHelpers';
import { pack, seededRng } from './helpers';

const T0 = Date.UTC(2026, 11, 9, 12);
const tuned = {
  ...pack,
  wreck: { ...pack.wreck, intactDropChance: 1, sizes: { ...pack.wreck.sizes, small: { ...pack.wreck.sizes.small, chance: 1 } } },
};
let clock = T0;
let db: Db;
let game: GameServer;
let port: number;

async function pilot(name: string) {
  const p = await makePlayer(game, name);
  const old = (await pilotedShip(db, p.characterId))!;
  const ship = await db.tx(async (q) => {
    await updateShip(q, old.id, { pilot_character_id: null });
    return createFittedShip(q, tuned, { typeKey: 'shihuang', skin: 'xuanqiong', ownerId: p.characterId, pilotId: p.characterId,
      systemId: old.system_id, stationId: old.station_id, fittingKey: 'fit_shihuang_std', code: 'GM', at: clock });
  });
  const conn = await TestClient.connect(port, p.username, p.password);
  await conn.waitFor((f) => f.type === MsgType.Welcome);
  expect((await conn.request(MsgType.Undock)).type).toBe(MsgType.Ok);
  await conn.waitFor((f) => f.type === MsgType.SystemEnter);
  return { charId: p.characterId, shipId: ship.id, conn };
}

let attacker: Awaited<ReturnType<typeof pilot>>;
let victim: Awaited<ReturnType<typeof pilot>>;

beforeAll(async () => {
  db = await openDb({ kind: 'pglite', dataDir: null });
  game = new GameServer({ db, pack: tuned, map, port: 0, tickMs: 0, now: () => clock, rng: seededRng(41), log: () => {} });
  port = await game.start();
  attacker = await pilot('拾遗者');
  victim = await pilot('负伤舰长');
});

afterAll(async () => {
  attacker?.conn.close();
  victim?.conn.close();
  await game.shutdown();
  await db.close();
});

const byOrigin = async (origin: string) => (await db.query<WreckRow>('select * from wreck where origin = $1', [origin]))[0];
const wreckEntity = (id: number) => [...game.universe.locate(attacker.shipId)!.sys.entities.values()]
  .find((e): e is WreckEntity => e.kind === 'wreck' && e.wreckId === id)!;

describe('M7b 残骸与打捞', () => {
  it('a damaged living NPC ship devours an open nearby wreck', async () => {
    const { sys, ship } = game.universe.locate(attacker.shipId)!;
    const pos = { ...ship.pos, x: ship.pos.x + 300_000 };
    const squad = sys.ai.createSquadron(sys, { owner: null, side: 'player', count: 1, fitting: 'fit_daiweina_std', name: '活体维修测试', pos });
    const npc = sys.ship(squad.shipIds[0])!;
    const wounded = npc.hp.armor = npc.hpMax.armor * 0.1;
    const at = clock - (tuned.wreck.reservedS + 1) * 1000;
    const wreck = await db.tx((q) => wreckOf(game).service.createWreck(q, {
      origin: 'npc-devour-fixture', systemId: sys.layout.systemId, position: { ...pos, x: pos.x + 1_000 },
      shipTypeKey: 'shuttle_spear', owner: null, at,
    }, [{ typeKey: 'grey_iron', quantity: 2 }]));
    await tickUntil(game, () => [...sys.entities.values()].some((entity) => entity.kind === 'wreck' && entity.wreckId === wreck!.id), 5);
    await tickUntil(game, () => ![...sys.entities.values()].some((entity) => entity.kind === 'wreck' && entity.wreckId === wreck!.id), 38);
    expect(await byOrigin('npc-devour-fixture')).toBeUndefined();
    expect(npc.hp.armor).toBeGreaterThan(wounded + npc.hpMax.armor * 0.15);
  });

  it('ship destroyed leaves wreck at the live position and destroys rigs', async () => {
    const local = game.universe.locate(attacker.shipId)!;
    const ship = local.sys.ship(victim.shipId)!;
    ship.pos = { ...local.ship.pos, x: local.ship.pos.x + 150 };
    const cargo = await createItem(db, { typeKey: 'grey_iron', quantity: 7, ownerId: victim.charId, locationType: 'cargo', locationId: ship.id }, 'GM', clock);
    const rigs = await db.query<{ item_id: number }>('select item_id from ship_fitting where ship_id = $1 and slot_type = $2', [ship.id, 'rig']);
    expect(rigs.length).toBeGreaterThan(0);
    destroyShip(local.sys, ship, local.ship);
    await tickN(game, 1);

    const row = await byOrigin(`ship:${ship.id}`);
    expect(row).toMatchObject({ pos_x: ship.pos.x, pos_y: ship.pos.y, pos_z: ship.pos.z,
      owner: { type: 'character', id: attacker.charId }, expires_at: clock + pack.wreck.lifetimeS * 1000 });
    const entity = wreckEntity(row.id);
    expect(entity).toMatchObject({ kind: 'wreck', visual: '舰船残骸_小' });
    const view = await attacker.conn.request(MsgType.WreckQuery, { entityId: entity.id });
    expect(view.type).toBe(MsgType.Ok);
    expect((view.payload as WreckView).loot).toContainEqual({ source: 'item', id: cargo.id, typeKey: cargo.type_key, quantity: 7, reservedUntil: null });
    const destroyed = await db.query<{ item_id: number }>(`select item_id from item_ledger where code = 'DESTROY' and item_id = any($1::bigint[])`, [rigs.map((r) => r.item_id)]);
    expect(destroyed).toHaveLength(rigs.length);

    const credits = () => db.query<{ delta: number; ref_id: number }>(`select delta,ref_id from training_ledger where character_id=$1 and source='pvp'`, [attacker.charId]);
    const [first] = await credits();
    expect(first.ref_id).toBe(ship.id);
    expect(first.delta).toBeGreaterThan(0);

    // 同一玩家开出另一艘舰，损失正常入账，同一天的训练点只计一次。
    const second = await db.tx(async (q) => {
      const capsule = (await pilotedShip(q, victim.charId))!;
      await updateShip(q, capsule.id, { pilot_character_id: null });
      return createFittedShip(q, tuned, { typeKey: 'shihuang', skin: 'xuanqiong', ownerId: victim.charId, pilotId: victim.charId,
        systemId: local.sys.layout.systemId, stationId: null, fittingKey: 'fit_shihuang_std', code: 'GM', at: clock });
    });
    const duplicateVictim = game.universe.placeShip(second, tuned.fittings.fit_shihuang_std.modules, ship.pos);
    destroyShip(local.sys, duplicateVictim, local.ship);
    await tickN(game, 1);
    expect(await db.query(`select 1 from player_ship_loss where ship_id=$1`, [second.id])).toHaveLength(1);
    expect(await credits()).toEqual([first]);
  });

  it('salvage yields materials after a module cycle and preserves unclaimed cargo', async () => {
    const local = game.universe.locate(attacker.shipId)!;
    const svc = wreckOf(game);
    const row = await db.tx((q) => svc.service.createWreck(q, { origin: 'test:reservedCargo', systemId: local.sys.layout.systemId,
      position: { ...local.ship.pos, x: local.ship.pos.x + 100 }, shipTypeKey: 'shihuang', owner: { type: 'character', id: victim.charId }, at: clock },
    [{ typeKey: 'grey_iron', quantity: 3 }, { typeKey: 'circuit_board', quantity: 1 }]));
    svc.publish(row!);
    const entity = wreckEntity(row!.id);
    const view = (await attacker.conn.request(MsgType.WreckQuery, { entityId: entity.id })).payload as WreckView;
    const first = view.loot[0];
    expect(first.reservedUntil).toBe(clock + pack.wreck.reservedS * 1000);
    const claim = { entityId: entity.id, source: first.source, id: first.id };
    expect((await attacker.conn.request(MsgType.WreckTake, claim)).type).toBe(MsgType.Error);
    const stolen = await attacker.conn.request(MsgType.WreckTake, { ...claim, acceptSuspect: true });
    expect(stolen.payload).toEqual({ suspectUntil: clock + pack.wreck.suspectS * 1000 });

    expect((await attacker.conn.request(MsgType.Lock, { target: entity.id })).type).toBe(MsgType.Ok);
    await tickUntil(game, () => local.ship.locks.some((lock) => lock.targetId === entity.id && lock.doneAt <= local.sys.time));
    const module = local.ship.modules.find((m) => m.type.family === 'salvager')!;
    expect((await attacker.conn.request(MsgType.ModuleActivate, { slot: module.slot, target: entity.id })).type).toBe(MsgType.Ok);
    await tickN(game, module.type.cycleTime!);
    expect((await byOrigin(row!.origin)).salvaged_at).toBeNull();
    await tickN(game, 1);
    expect((await byOrigin(row!.origin)).salvaged_at).toBe(clock);
    const remainder = wreckEntity(row!.id);
    expect(remainder).toMatchObject({ visual: '货柜', salvageable: false, expiresAt: row!.expires_at });
    const left = (await attacker.conn.request(MsgType.WreckQuery, { entityId: remainder.id })).payload as WreckView;
    expect(left.loot.map((x) => x.typeKey)).toEqual(['circuit_board']);
    const products = await db.query<{ type_key: string }>(`select type_key from item_ledger where code = 'SALVAGE' and owner_id = $1`, [attacker.charId]);
    expect(products.length).toBeGreaterThan(0);
    expect(products.every((p) => p.type_key.startsWith('salvage_'))).toBe(true);

    clock = row!.expires_at;
    await svc.service.expire();
    await svc.scene.sync([local.sys]);
    expect(await byOrigin(row!.origin)).toBeUndefined();
    expect(local.sys.wreck(remainder.id)).toBeUndefined();
    expect(await svc.service.suspectUntil(attacker.charId)).toBeNull();
  });

  it('numeric battle wrecks persist with the battle report', async () => {
    const owner = attacker.charId;
    const systemId = game.universe.locate(attacker.shipId)!.sys.layout.systemId;
    const npc = pack.npcs.npc_raider;
    const winner = buildSquad(tuned, { id: -1, fleetId: null, ownerId: owner, typeKey: 'long_ji', count: 4 })!;
    const loser = buildSquad(tuned, { id: -2, fleetId: null, ownerId: null, typeKey: pack.fittings[npc.fitting].shipType, npcKey: npc.key, count: 1 })!;
    const force = (id: number | null): BForce => ({ fleetId: null, ownerId: id, commanderId: null, damageK: 1,
      hpK: 1, resist: 0, retreatAt: 1, priority: 'large', startPower: 1, withdrawing: null, gone: false });
    const state: BState = { round: 0, sides: [{ label: '远征队', forces: [force(owner)], squads: [winner], waves: [] },
      { label: '无旗者', forces: [force(null)], squads: [loser], waves: [] }], events: [], kills: [], replay: [], damageByOwner: {}, ended: null };
    const rng = seededRng(2);
    for (let round = 0; round < 60 && !state.ended; round++) resolveRound(state, rng);
    expect(state.ended).toEqual({ winner: 'a' });
    const saved: BattleSaved = { state, nextRoundAt: clock, switches: [{ mode: 'numeric', at: clock }], siteSystemId: null };
    const id = await insertBattle(db, { mode: 'numeric', systemId, state: saved, at: clock });
    const reportId = await battlesOf(game).finish({ id, mode: 'numeric', systemId, startedAt: clock, saved });
    expect(reportId).toBeGreaterThan(0);
    const wrecks = await db.query<WreckRow>('select * from wreck where origin like $1', [`battle:${id}:%`]);
    expect(wrecks).toHaveLength(state.kills.length);
    expect(wrecks.find((r) => r.ship_type_key === loser.typeKey)).toMatchObject({ system_id: systemId, owner: { type: 'character', id: owner } });
  });

  it('batched wreck drops preserve blueprint copies and their ledger on retry', async () => {
    const { sys, ship } = game.universe.locate(attacker.shipId)!;
    const service = wreckOf(game).service;
    const origin = { systemId: sys.layout.systemId, position: ship.pos, shipTypeKey: 'shihuang', owner: null, at: clock };
    const blueprint = 'standard_ammo_box_bpo';
    const drops = [
      { ...origin, origin: 'test:batch:1', loot: [
        { typeKey: 'grey_iron', quantity: 3 }, { typeKey: blueprint, quantity: 2, runs: 4 }, { typeKey: blueprint, quantity: 1, runs: 7 },
      ] },
      { ...origin, origin: 'test:batch:2', loot: [{ typeKey: blueprint, quantity: 1, runs: 9 }] },
    ];
    const wrecks = await db.tx((q) => service.createWrecks(q, drops));
    expect(wrecks.map((w) => w.origin)).toEqual(drops.map((d) => d.origin));
    expect(await db.tx((q) => service.createWrecks(q, drops))).toEqual([]);
    const loot = await Promise.all(wrecks.map((w) => wreckItems(db, w.id)));
    expect(loot.map((items) => items.map((item) => [item.type_key, item.quantity, item.runs_left]))).toEqual([
      [['grey_iron', 3, null], [blueprint, 1, 4], [blueprint, 1, 4], [blueprint, 1, 7]],
      [[blueprint, 1, 9]],
    ]);
    const ledger = await db.query(
      `select item_id, type_key, delta, owner_id, to_loc, ref_id, at from item_ledger
       where code = 'NPC_LOOT' and ref_type = 'wreck' and ref_id = any($1::bigint[]) order by item_id`, [wrecks.map((w) => w.id)],
    );
    expect(ledger).toEqual(loot.flat().map((item) => ({ item_id: item.id, type_key: item.type_key, delta: item.quantity,
      owner_id: 0, to_loc: `wreck:${item.location_id}`, ref_id: item.location_id, at: clock })));
  });
});
