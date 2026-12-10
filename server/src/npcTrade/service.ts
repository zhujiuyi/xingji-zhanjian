import { FACTION_NAME, type FactionKey } from '@xj/shared/config/types';
import { hopMsOf } from '@xj/shared/formulas/strategic';
import { encodeFleetOwner } from '@xj/shared/military/types';
import { CONVOY_GATE_DWELL_MS, type ConvoyCargo, type ConvoyView } from '@xj/shared/npcEconomy/convoy';
import type { Queryable } from '../db/db';
import type { GameServer } from '../game';
import { tradeHubOf } from '../market/regions';
import { deleteFleet, fleetById, insertSquadron, squadronsOf, updateFleet, type FleetRow } from '../military/fleetRepo';
import { insertNpcFleet } from '../npcArmy/armyRepo';
import { depotCell, saveDepot, type DepotRow } from '../npcEconomy/depotRepo';
import { controlOf } from '../territory/control';
import { planetControl } from '../territory/controlRepo';
import { convoyRoute, loadConvoyCargo } from './planning';
import * as R from './repo';

export interface ConvoyDepot {
  regionId: number;
  rows: ReadonlyMap<string, DepotRow>;
}

/** 结算运输舰损失后在同一事务里可交给残骸模块。 */
export interface ConvoyHaulerLoss {
  origin: string;
  faction: FactionKey;
  shipTypeKey: string;
  cargo: ConvoyCargo[];
}

const stopped = (fleet: FleetRow): boolean => (fleet.status === 'garrison' || fleet.status === 'docked') && !fleet.orders.length;

export class NpcConvoyService {
  constructor(private readonly game: GameServer) {}

  /** 小时结算已经锁定各物资库；出库与创建舰队和货单在该事务内一起完成。 */
  async dispatch(q: Queryable, faction: FactionKey, depots: readonly ConvoyDepot[], hour: number): Promise<number[]> {
    const { map, pack } = this.game;
    const avoid = await R.blockadeSystems(q, (id) => map.regions[id]?.systemIds ?? [], hour);
    const systemOf = (regionId: number) => {
      const hub = tradeHubOf(map, pack, regionId);
      return hub == null ? map.regions[regionId].capitalSystemId : map.stations[hub].systemId;
    };
    const routes = new Map<string, number[] | null>();
    const routeBetween = (from: number, to: number) => {
      const key = `${from}:${to}`;
      if (!routes.has(key)) routes.set(key, convoyRoute(map, systemOf(from), systemOf(to), avoid));
      return routes.get(key) ?? null;
    };
    const pending = new Map((await R.pendingDeliveries(q, faction, hour)).map((r) => [`${r.destination_region_id}:${r.category}`, r]));
    const cellsByCategory = new Map<string, DepotRow[]>();
    for (const { regionId, rows } of depots) {
      if (controlOf(this.game).regionController(regionId) !== faction) continue;
      for (const cell of rows.values()) {
        if (cell.owner !== faction || cell.region_id !== regionId || cell.target <= 0) continue;
        const tier = cellsByCategory.get(cell.category) ?? [];
        tier.push(cell);
        cellsByCategory.set(cell.category, tier);
      }
    }
    const launched: number[] = [];
    const updated = new Set<DepotRow>();
    const { surplus, shortage } = pack.npcEconomy.logistics;
    for (const [category, cells] of cellsByCategory) {
      const needs = cells.flatMap((cell) => {
        const supply = pending.get(`${cell.region_id}:${category}`);
        const ratio = 1 - (cell.stock + (supply?.units ?? 0)) / cell.target;
        return ratio > shortage && !supply?.dispatched ? [{ cell, ratio }] : [];
      }).sort((a, b) => b.ratio - a.ratio || a.cell.region_id - b.cell.region_id);
      for (const { cell: to, ratio } of needs) {
        const sources = cells.flatMap((from) => {
          if (1 - from.stock / from.target >= surplus) return [];
          const route = routeBetween(from.region_id, to.region_id);
          return route ? [{ from, route }] : [];
        }).sort((a, b) => a.route.length - b.route.length || a.from.region_id - b.from.region_id);
        for (const { from, route } of sources) {
          const cargo = loadConvoyCargo(pack, category, Math.min(from.stock - from.target, to.target * ratio));
          if (!cargo.length) continue;
          const id = await this.launch(q, faction, from, to, route, cargo, hour);
          from.stock -= cargo.reduce((total, hold) => total + hold.depotUnits, 0);
          updated.add(from);
          launched.push(id);
          break;
        }
      }
    }
    await saveDepot(q, [...updated], hour);
    return launched;
  }

  private async launch(q: Queryable, faction: FactionKey, from: DepotRow, to: DepotRow, route: number[], cargo: ConvoyCargo[], at: number): Promise<number> {
    const { pack } = this.game;
    const { haulerType, escort } = pack.npcArmy.convoy;
    const owner = encodeFleetOwner({ type: 'npcFaction', faction });
    const fleetId = await insertNpcFleet(q, { ownerId: owner.ownerId, name: `${FACTION_NAME[faction]}商船队`, systemId: route[0], stationId: null, at });
    const haulers = await insertSquadron(q, { fleetId, typeKey: haulerType, count: cargo.length, crewGrade: pack.npcArmy.crewGrade.convoy, at });
    const escorts = pack.npcArmy.formations[faction][escort];
    for (const s of escorts) await insertSquadron(q, { fleetId, typeKey: s.typeKey, count: s.count, crewGrade: pack.npcArmy.crewGrade[escort], at });
    await this.startLeg(q, fleetId, route[1], [haulerType, ...escorts.map((e) => e.typeKey)], at);
    await R.insertConvoy(q, {
      fleet_id: fleetId, hauler_squadron_id: haulers.id, hauler_type: haulerType, faction_key: faction, category: from.category,
      source_region_id: from.region_id, destination_region_id: to.region_id, destination_system_id: route[route.length - 1], route, departed_at: at,
    }, cargo);
    return fleetId;
  }

  private async startLeg(q: Queryable, fleetId: number, systemId: number, types: string[], at: number): Promise<void> {
    const travelMs = hopMsOf(types.map((typeKey) => this.game.pack.ships[typeKey].class));
    // 每次只发一跳，正常的 fleetArrived 会把舰队停在中途星系，原有遭遇逻辑即可拦截。
    await updateFleet(q, fleetId, {
      status: 'marching', station_id: null, orders: [{ kind: 'move', systemId }], next_system_id: systemId, next_arrive_at: at + travelMs,
    }, at);
  }

  /** 中途星门的驻守期结束后继续下一跳；战斗中的舰队由原有战斗流程处理。 */
  async advanceStopovers(at = this.game.now()): Promise<number> {
    const { map } = this.game;
    const cutoff = at - CONVOY_GATE_DWELL_MS;
    const waiting = await R.fleetIdsAtStopover(this.game.db, cutoff);
    if (!waiting.length) return 0;
    const avoid = await R.blockadeSystems(this.game.db, (id) => map.regions[id]?.systemIds ?? [], at);
    let moved = 0;
    for (const id of waiting) {
      const departed = await this.game.db.tx(async (q) => {
        const fleet = await fleetById(q, id, true);
        if (!fleet || !stopped(fleet) || fleet.updated_at > cutoff) return false;
        const convoy = await R.convoyOf(q, id, true);
        if (!convoy || convoy.status !== 'inTransit' || convoy.destination_system_id === fleet.system_id) return false;
        const index = convoy.route.indexOf(fleet.system_id);
        let remaining = index < 0 ? null : convoy.route.slice(index);
        if (!remaining || remaining.slice(1).some((systemId) => avoid.has(systemId))) {
          const blocked = new Set(avoid);
          blocked.delete(fleet.system_id); // 已在封锁区时允许驶离。
          remaining = convoyRoute(map, fleet.system_id, convoy.destination_system_id, blocked);
          if (!remaining) return false;
          await R.saveRoute(q, id, remaining);
        }
        const squads = await squadronsOf(q, [id]);
        if (!squads.length) return false;
        await this.startLeg(q, id, remaining[1], squads.map((s) => s.type_key), at);
        return true;
      });
      if (departed) moved++;
    }
    return moved;
  }

  async view(fleetId: number): Promise<ConvoyView | null> {
    const row = await R.convoyOf(this.game.db, fleetId);
    return row ? {
      fleetId: row.fleet_id, faction: row.faction_key, sourceRegionId: row.source_region_id, destinationRegionId: row.destination_region_id,
      route: row.route, departedAt: row.departed_at, status: row.status,
    } : null;
  }

  /** 单舰的残骸来源在重试、重启或实时／数值切换时只匹配一张货单。 */
  async claimWreckCargo(q: Queryable, fleetId: number, squadronId: number, origin: string, at: number): Promise<ConvoyHaulerLoss | null> {
    const convoy = await R.convoyOf(q, fleetId, true);
    if (!convoy || convoy.status !== 'inTransit' || convoy.hauler_squadron_id !== squadronId) return null;
    const hold = await R.loseHoldForWreck(q, fleetId, origin, at);
    if (!hold) return null;
    if ((await R.activeHolds(q, fleetId)).length === 0) await R.finishConvoy(q, fleetId, 'lost', at);
    return {
      origin: `convoy:${convoy.fleet_id}:${hold.hauler_no}`, faction: convoy.faction_key, shipTypeKey: convoy.hauler_type,
      cargo: hold.quantity ? [{ typeKey: hold.type_key, quantity: hold.quantity, depotUnits: hold.depot_units, packaged: hold.packaged }] : [],
    };
  }

  /** 战略层实际到站后才入库，重复扫描或重启不会重复交付。 */
  async unloadArrivals(at = this.game.now()): Promise<number> {
    let delivered = 0;
    for (const id of await R.fleetIdsAtDestination(this.game.db)) {
      const result = await this.game.db.tx((q) => this.unload(q, id, at));
      if (result) delivered++;
    }
    return delivered;
  }

  private async unload(q: Queryable, fleetId: number, at: number): Promise<boolean> {
    const fleet = await fleetById(q, fleetId, true);
    if (!fleet || !stopped(fleet)) return false;
    const convoy = await R.convoyOf(q, fleetId, true);
    if (!convoy || convoy.status === 'delivered') return false;
    if (convoy.status === 'lost') {
      await deleteFleet(q, fleetId);
      return false;
    }
    if (convoy.destination_system_id !== fleet.system_id) return false;
    const { map } = this.game;
    const capital = map.systems[map.regions[convoy.destination_region_id].capitalSystemId];
    const control = await planetControl(q, capital.capitalPlanetId, true);
    if ((control ? control.controller_key : capital.faction) !== convoy.faction_key) return false;
    let holds = await R.activeHolds(q, fleetId);
    const surviving = (await squadronsOf(q, [fleetId])).find((s) => s.id === convoy.hauler_squadron_id)?.count ?? 0;
    if (surviving < holds.length) {
      // 损失的运输舰不一定留下残骸（残骸才会结清货单）；到站时按实际存活数结清，避免永远卸不了货。
      await R.loseHoldsBeyond(q, fleetId, surviving, at);
      holds = holds.slice(0, surviving);
      if (!holds.length) {
        await R.finishConvoy(q, fleetId, 'lost', at);
        await deleteFleet(q, fleetId);
        return false;
      }
    }
    if (surviving !== holds.length) return false;
    const depot = await depotCell(q, convoy.faction_key, convoy.destination_region_id, convoy.category, true);
    if (!depot) return false;
    depot.stock += holds.reduce((sum, h) => sum + h.depot_units, 0);
    await saveDepot(q, [depot], at);
    await R.finishConvoy(q, fleetId, 'delivered', at);
    await deleteFleet(q, fleetId);
    return true;
  }
}
