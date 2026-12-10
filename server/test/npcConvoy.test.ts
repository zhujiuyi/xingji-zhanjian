import { describe, expect, it } from 'vitest';
import { CONVOY_GATE_DWELL_MS, CONVOY_RAID_STANDING_LOSS } from '@xj/shared/npcEconomy/convoy';
import { battlesOf } from '../src/battle';
import { openDb } from '../src/db/db';
import { runMigrations } from '../src/db/migrate';
import { factionOf } from '../src/faction';
import { GameServer } from '../src/game';
import { tradeHubOf } from '../src/market/regions';
import { fleetById, insertFleet, insertSquadron, squadronsOf, updateFleet, updateSquadron } from '../src/military/fleetRepo';
import { depotCell, depotOf, saveDepot } from '../src/npcEconomy/depotRepo';
import { register as registerConvoys } from '../src/npcTrade';
import { convoyRoute, loadConvoyCargo } from '../src/npcTrade/planning';
import { activeHolds, convoyOf } from '../src/npcTrade/repo';
import { strategicOf } from '../src/strategic';
import { wreckOf } from '../src/wreck';
import { wreckItems } from '../src/wreck/repo';
import { makePlayer, map } from './gameHelpers';
import { pack, seededRng } from './helpers';

describe('NPC 商船队', () => {
  it('loads real cargo within the item-volume and depot-equivalent limits', () => {
    const config = pack.npcArmy.convoy;
    const volume = pack.ships[config.haulerType].attributes.cargo;
    const cargo = loadConvoyCargo(pack, 'ship_cruiser', 200_000);
    expect(cargo).toHaveLength(config.haulers.max);
    for (const hold of cargo) {
      expect(hold.packaged).toBe(true);
      expect(hold.quantity * pack.items[hold.typeKey].volume).toBeLessThanOrEqual(volume);
      expect(hold.depotUnits).toBeCloseTo(hold.quantity * pack.npcEconomy.items[hold.typeKey].factor);
    }
    const ammo = loadConvoyCargo(pack, 'ammo_m', 200_000);
    expect(ammo).toHaveLength(config.haulers.max);
    for (const hold of ammo) expect(hold.depotUnits).toBeLessThanOrEqual(config.capacityPerHauler);
  });

  it('marches around a blockade, credits survivors on arrival and consumes each loss once', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    try {
      await runMigrations(db);
      let clock = Date.UTC(2026, 11, 23, 12);
      const config = { ...pack, wreck: { ...pack.wreck, intactDropChance: 1 } };
      const makeGame = () => new GameServer({ port: 0, pack: config, map, db, tickMs: 0, rng: seededRng(4), now: () => clock, log: () => {} });
      let game = makeGame();
      let convoys = registerConvoys(game);
      const faction = 'xuanqiong';
      const category = 'fuel_rod';
      const source = Object.values(map.regions).find((r) => r.zone === 'fief' && map.systems[r.capitalSystemId].faction === faction)!;
      const destination = Object.values(map.regions).find((r) => r.zone === 'core' && map.systems[r.capitalSystemId].faction === faction)!;
      const sourceSystem = map.stations[tradeHubOf(map, pack, source.id)!].systemId;
      const destinationSystem = map.stations[tradeHubOf(map, pack, destination.id)!].systemId;
      const blocked = convoyRoute(map, sourceSystem, destinationSystem, new Set())![1];
      await db.query(
        "insert into npc_economy_event (kind, region_id, route, starts_at, ends_at) values ('pirateBlockade',$1,$2::jsonb,$3,$4)",
        [map.systems[blocked].regionId, JSON.stringify([blocked]), clock, clock + 3_600_000],
      );
      const initialSourceStock = 300_000;
      const initialDestinationStock = 5_000;
      const seedDepots = () => saveDepot(db, [
        { owner: faction, region_id: source.id, category, target: 100_000, stock: initialSourceStock },
        { owner: faction, region_id: destination.id, category, target: 200_000, stock: initialDestinationStock },
      ], clock);
      await seedDepots();
      const launch = () => db.tx(async (q) => {
        const depots = [];
        for (const regionId of [source.id, destination.id].sort()) {
          const rows = await depotOf(q, faction, regionId, true);
          depots.push({ regionId, rows: new Map(rows.map((r) => [r.category, r])) });
        }
        return convoys.dispatch(q, faction, depots, clock);
      });
      const ids = await launch();
      expect(ids).toHaveLength(1);
      expect(await launch()).toEqual([]);
      const fleetId = ids[0];
      const convoy = (await convoyOf(db, fleetId))!;
      expect(convoy.route).not.toContain(blocked);
      expect(convoy.route.at(-1)).toBe(destinationSystem);
      const fleet = await fleetById(db, fleetId);
      expect(fleet).toMatchObject({ owner_type: 'npcFaction', system_id: sourceSystem, next_system_id: convoy.route[1], status: 'marching' });
      const squads = await squadronsOf(db, [fleetId]);
      const transport = squads.find((s) => s.id === convoy.hauler_squadron_id)!;
      expect(transport.type_key).toBe(pack.npcArmy.convoy.haulerType);
      expect(squads.filter((s) => s.id !== transport.id).map((s) => ({ typeKey: s.type_key, count: s.count })))
        .toEqual(pack.npcArmy.formations[faction][pack.npcArmy.convoy.escort]);
      const cargo = await activeHolds(db, fleetId);
      expect(transport.count).toBe(cargo.length);
      const dispatched = cargo.reduce((sum, hold) => sum + hold.depot_units, 0);
      expect((await depotCell(db, faction, source.id, category))?.stock).toBeCloseTo(initialSourceStock - dispatched);
      expect((await depotCell(db, faction, destination.id, category))?.stock).toBe(initialDestinationStock);
      expect(await convoys.unloadArrivals()).toBe(0);

      // 重建服务后继续从已保存的下一跳准时推进。
      game = makeGame();
      convoys = registerConvoys(game);
      const captain = await makePlayer(game, '商路伏击者', 'xuanqiong', { skills: 'starter' });
      const beforeRaid = await factionOf(game).factionStandingOf(captain.characterId, faction);
      const survivors = transport.count - 1;
      const wreckOrigin = {
        origin: 'battle:7:1', fleetId, squadronId: transport.id, owner: { type: 'character' as const, id: captain.characterId }, at: clock,
        shipTypeKey: transport.type_key, systemId: sourceSystem, position: game.universe.layoutFor(sourceSystem).spawn,
      };
      const wreckService = wreckOf(game).service;
      const wreck = await db.tx(async (q) => {
        const row = await wreckService.createWreck(q, wreckOrigin);
        await updateSquadron(q, transport.id, { count: survivors }, clock);
        return row!;
      });
      const lostHold = cargo[cargo.length - 1];
      expect(await wreckItems(db, wreck.id)).toMatchObject([{ type_key: 'fuel_rod', quantity: lostHold.quantity, packaged: false }]);
      expect(await db.tx((q) => wreckService.createWreck(q, wreckOrigin))).toBeNull();
      expect(await factionOf(game).factionStandingOf(captain.characterId, faction)).toBeCloseTo(beforeRaid - CONVOY_RAID_STANDING_LOSS);

      const stopovers: number[] = [];
      game.events.on('fleetArrived', async (e) => {
        if (e.fleetId === fleetId && (await fleetById(db, fleetId))?.status === 'garrison') stopovers.push(e.systemId);
      });
      for (const systemId of convoy.route.slice(1)) {
        clock = (await fleetById(db, fleetId))!.next_arrive_at!;
        expect(await strategicOf(game).advance()).toBe(1);
        expect(await fleetById(db, fleetId)).toMatchObject({ system_id: systemId, orders: [], status: 'garrison' });
        expect(await convoys.advanceStopovers()).toBe(0);
        if (systemId === destinationSystem) break;
        clock += CONVOY_GATE_DWELL_MS;
        expect(await convoys.advanceStopovers()).toBe(1);
        expect(await convoys.advanceStopovers()).toBe(0);
      }
      expect(stopovers).toEqual(convoy.route.slice(1));
      const remaining = dispatched - lostHold.depot_units;
      expect(await convoys.unloadArrivals()).toBe(1);
      expect(await convoys.unloadArrivals()).toBe(0);
      expect(await fleetById(db, fleetId)).toBeNull();
      expect(await convoys.view(fleetId)).toMatchObject({ status: 'delivered', route: convoy.route });
      expect((await depotCell(db, faction, destination.id, category))?.stock).toBeCloseTo(initialDestinationStock + remaining);

      clock += 3_600_000;
      await seedDepots();
      const [nextConvoyId] = await launch();
      const nextConvoy = (await convoyOf(db, nextConvoyId))!;
      const firstStop = nextConvoy.route[1];
      clock = (await fleetById(db, nextConvoyId))!.next_arrive_at!;
      await strategicOf(game).advance();
      expect(map.systems[firstStop].band).toBe('low');
      const raider = await insertFleet(db, { ownerId: captain.characterId, name: '拦截测试编队', systemId: firstStop, stationId: null, at: clock, rentPaidUntil: clock });
      await insertSquadron(db, { fleetId: raider.id, typeKey: 'long_ji', count: 40, at: clock });
      await updateFleet(db, raider.id, { tactics: { priority: 'small' } }, clock);
      const visible = await strategicOf(game).visibleFor(raider.owner_id);
      expect(visible.fleets.find((f) => f.fleetId === nextConvoyId)).toMatchObject({ merchantFaction: faction, status: 'garrison' });
      const ally = await makePlayer(game, '商路护卫', 'xuanqiong', { skills: 'starter' });
      const escort = await insertFleet(db, { ownerId: ally.characterId, name: '商船护航队', systemId: firstStop, stationId: null, at: clock, rentPaidUntil: clock });
      await insertSquadron(db, { fleetId: escort.id, typeKey: 'shuttle_spear', count: 1, at: clock });
      await strategicOf(game).visibleFor(ally.characterId);
      expect(await strategicOf(game).setOrders(ally.characterId, { fleetIds: [escort.id], order: { kind: 'escort', targetFleetId: nextConvoyId } })).toBeNull();
      const battle = new Promise<number[]>((resolve) => {
        game.events.on('battleStarted', (event) => resolve(event.fleetIds));
      });
      expect(await strategicOf(game).setOrders(raider.owner_id, { fleetIds: [raider.id], order: { kind: 'attack', targetFleetId: nextConvoyId } })).toBeNull();
      expect(await battle).toEqual(expect.arrayContaining([raider.id, nextConvoyId, escort.id]));
      expect(battlesOf(game).battleIn(firstStop)?.saved.state.sides[1].forces.map((force) => force.fleetId)).toContain(escort.id);
      clock += CONVOY_GATE_DWELL_MS;
      expect(await convoys.advanceStopovers()).toBe(0);
      expect((await fleetById(db, nextConvoyId))?.status).toBe('combat');
      const combat = battlesOf(game);
      for (let round = 0; round < 40 && combat.battleIn(firstStop); round++) {
        clock += 10_000;
        await combat.tick();
      }
      expect(combat.battleIn(firstStop)).toBeUndefined();
      const seized = await db.query<{ n: number }>("select count(*)::int as n from npc_trade_convoy_hold where fleet_id = $1 and fate = 'lost' and wreck_origin like 'battle:%'", [nextConvoyId]);
      expect(seized[0].n).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  });

  it('unloads at the destination even when a hauler was lost without a wreck', async () => {
    const db = await openDb({ kind: 'pglite', dataDir: null });
    try {
      await runMigrations(db);
      const clock = Date.UTC(2026, 11, 23, 12);
      const game = new GameServer({ port: 0, pack, map, db, tickMs: 0, rng: seededRng(4), now: () => clock, log: () => {} });
      const convoys = registerConvoys(game);
      const faction = 'xuanqiong';
      const category = 'fuel_rod';
      const source = Object.values(map.regions).find((r) => r.zone === 'fief' && map.systems[r.capitalSystemId].faction === faction)!;
      const destination = Object.values(map.regions).find((r) => r.zone === 'core' && map.systems[r.capitalSystemId].faction === faction)!;
      await saveDepot(db, [
        { owner: faction, region_id: source.id, category, target: 100_000, stock: 300_000 },
        { owner: faction, region_id: destination.id, category, target: 200_000, stock: 5_000 },
      ], clock);
      const [fleetId] = await db.tx(async (q) => {
        const depots = [];
        for (const regionId of [source.id, destination.id].sort()) {
          const rows = await depotOf(q, faction, regionId, true);
          depots.push({ regionId, rows: new Map(rows.map((r) => [r.category, r])) });
        }
        return convoys.dispatch(q, faction, depots, clock);
      });
      const convoy = (await convoyOf(db, fleetId))!;
      const holds = await activeHolds(db, fleetId);
      expect(holds.length).toBeGreaterThan(1);
      // 运输舰少了一艘，但没有生成残骸（货单仍是 loaded），舰队到站停下
      await updateSquadron(db, convoy.hauler_squadron_id, { count: holds.length - 1 }, clock);
      await updateFleet(db, fleetId, { system_id: convoy.destination_system_id, status: 'garrison', orders: [], next_system_id: null, next_arrive_at: null }, clock);
      expect(await convoys.unloadArrivals()).toBe(1);
      expect(await fleetById(db, fleetId)).toBeNull();
      const delivered = holds.slice(0, -1).reduce((sum, hold) => sum + hold.depot_units, 0);
      expect((await depotCell(db, faction, destination.id, category))?.stock).toBeCloseTo(5_000 + delivered);
      const [lost] = await db.query<{ fate: string }>('select fate from npc_trade_convoy_hold where fleet_id = $1 and hauler_no = $2', [fleetId, holds.at(-1)!.hauler_no]);
      expect(lost.fate).toBe('lost');
    } finally {
      await db.close();
    }
  });
});
